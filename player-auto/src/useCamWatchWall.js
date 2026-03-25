import { useEffect, useRef } from "react";
import { io } from "socket.io-client";

const ICE_SERVERS = {
  iceServers: [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" }
  ]
};

function playVideoHard(video) {
  if (!video) return;
  const run = () => {
    const p = video.play();
    if (p && typeof p.then === "function") p.catch(() => {});
  };
  run();
  requestAnimationFrame(run);
  setTimeout(run, 50);
  setTimeout(run, 300);
}

/**
 * Wall + switchboard WebRTC — same role as switch-view.html.
 * When focusToken changes, peers are torn down and wall:refocus asks members to re-offer.
 */
export function useCamWatchWall(camwatchOrigin, adminSecret, focusToken) {
  const videoRef = useRef(null);
  const socketRef = useRef(null);
  const peersRef = useRef({});
  const pendingIceRef = useRef({});
  const focusRef = useRef(focusToken);
  focusRef.current = focusToken;

  useEffect(() => {
    if (!camwatchOrigin || !adminSecret) return undefined;

    const socket = io(camwatchOrigin, {
      transports: ["websocket", "polling"],
      upgrade: true
    });
    socketRef.current = socket;

    const stopPeer = (token) => {
      const p = peersRef.current[token];
      if (p) {
        try {
          p.pc.close();
        } catch (_) {}
        delete peersRef.current[token];
      }
      delete pendingIceRef.current[token];
    };

    const handleOffer = async (token, memberSocketId, offer) => {
      if (token !== focusRef.current) return;
      stopPeer(token);

      const pc = new RTCPeerConnection(ICE_SERVERS);
      peersRef.current[token] = { pc, memberSocketId };

      pc.onicecandidate = ({ candidate }) => {
        if (candidate) {
          socket.emit("webrtc:ice-candidate", {
            targetSocketId: memberSocketId,
            candidate,
            branch: "wall"
          });
        }
      };

      pc.ontrack = (event) => {
        if (token !== focusRef.current) return;
        const video = videoRef.current;
        const stream =
          event.streams[0] || (event.track ? new MediaStream([event.track]) : null);
        if (video && stream) {
          video.srcObject = stream;
          video.onloadedmetadata = () => playVideoHard(video);
          playVideoHard(video);
        }
      };

      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      const queued = pendingIceRef.current[token];
      if (queued && queued.length) {
        for (const c of queued) {
          await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
        }
        delete pendingIceRef.current[token];
      }

      socket.emit("webrtc:answer", {
        targetSocketId: memberSocketId,
        answer,
        branch: "wall"
      });
    };

    socket.on("connect", () => {
      socket.emit("admin:join", {
        adminSecret,
        wall: true,
        switchboardView: true
      });
    });

    socket.on("admin:auth-ok", () => {
      socket.emit("admin:request-member-offers");
    });

    socket.on("webrtc:offer", async ({ token, socketId, offer, branch }) => {
      if (branch === "control") return;
      if (!focusRef.current || token !== focusRef.current) return;
      await handleOffer(token, socketId, offer);
    });

    socket.on("webrtc:ice-candidate", ({ token, socketId, candidate, branch }) => {
      if (!candidate || branch === "control") return;
      if (!focusRef.current || token !== focusRef.current) return;
      const peer = peersRef.current[token];
      if (peer) {
        peer.pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(console.warn);
      } else {
        if (!pendingIceRef.current[token]) pendingIceRef.current[token] = [];
        pendingIceRef.current[token].push(candidate);
      }
    });

    socket.on("admin:camera-toggle", ({ token, active }) => {
      if (token === focusRef.current && !active && videoRef.current) {
        videoRef.current.srcObject = null;
      }
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
      Object.keys(peersRef.current).forEach((t) => stopPeer(t));
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [camwatchOrigin, adminSecret]);

  useEffect(() => {
    Object.keys(peersRef.current).forEach((t) => {
      try {
        peersRef.current[t].pc.close();
      } catch (_) {}
      delete peersRef.current[t];
    });
    pendingIceRef.current = {};
    if (videoRef.current) videoRef.current.srcObject = null;

    if (!focusToken) return undefined;

    const socket = socketRef.current;
    if (socket?.connected) {
      socket.emit("wall:refocus");
    }

    return undefined;
  }, [focusToken]);

  return videoRef;
}
