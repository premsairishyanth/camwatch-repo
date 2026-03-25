import { useCallback, useEffect, useRef, useState } from "react";
import { useCamWatchWall } from "./useCamWatchWall.js";

const POLL_MS = 100;

function defaultCamWatchOrigin() {
  if (import.meta.env.VITE_CAMWATCH_ORIGIN) {
    return String(import.meta.env.VITE_CAMWATCH_ORIGIN).replace(/\/$/, "");
  }
  if (typeof window === "undefined") return "";
  const { protocol, hostname, port } = window.location;
  if (protocol === "https:") {
    return `${protocol}//${hostname}${port ? `:${port}` : ""}`;
  }
  return `https://${hostname}:3000`;
}

export default function App() {
  const [camwatchOrigin, setCamwatchOrigin] = useState(defaultCamWatchOrigin);
  const [adminSecret, setAdminSecret] = useState("admin123");
  /** Session ready: bulk grid exists — no UI shown on failure */
  const [sessionOk, setSessionOk] = useState(false);
  const [focusToken, setFocusToken] = useState(null);

  const lastNameRef = useRef("");
  const videoRef = useCamWatchWall(
    sessionOk ? camwatchOrigin : "",
    sessionOk ? adminSecret : "",
    focusToken
  );

  useEffect(() => {
    const qs = new URLSearchParams(window.location.search);
    const s = qs.get("secret");
    const o = qs.get("camwatchOrigin");
    if (s) setAdminSecret(s);
    if (o) setCamwatchOrigin(o.replace(/\/$/, ""));
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function check() {
      if (!camwatchOrigin || !adminSecret) {
        if (!cancelled) setSessionOk(false);
        return;
      }
      try {
        const r = await fetch(
          `${camwatchOrigin}/api/bulk-session-info?adminSecret=${encodeURIComponent(adminSecret)}`
        );
        if (!r.ok) {
          if (!cancelled) setSessionOk(false);
          return;
        }
        const info = await r.json();
        if (!info.active || !info.slots?.length) {
          if (!cancelled) setSessionOk(false);
          return;
        }
        if (!cancelled) setSessionOk(true);
      } catch {
        if (!cancelled) setSessionOk(false);
      }
    }
    check();
    const t = setInterval(check, 8000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [camwatchOrigin, adminSecret]);

  useEffect(() => {
    if (!sessionOk) {
      setFocusToken(null);
      lastNameRef.current = "";
    }
  }, [sessionOk]);

  const pollName = useCallback(async () => {
    const r = await fetch(
      `${camwatchOrigin}/api/poll-player-name?adminSecret=${encodeURIComponent(adminSecret)}`
    );
    if (!r.ok) return "";
    const d = await r.json().catch(() => ({}));
    if (!d.ok) return "";
    return typeof d.name === "string" ? d.name.trim() : "";
  }, [camwatchOrigin, adminSecret]);

  const resolveName = useCallback(
    async (nameStr) => {
      const r = await fetch(`${camwatchOrigin}/api/resolve-player-by-name`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ adminSecret, name: nameStr })
      });
      return r.json();
    },
    [camwatchOrigin, adminSecret]
  );

  useEffect(() => {
    if (!sessionOk) return undefined;

    const tick = async () => {
      try {
        const nameStr = await pollName();
        if (!nameStr) {
          setFocusToken(null);
          lastNameRef.current = "";
          return;
        }
        if (nameStr === lastNameRef.current) return;

        const res = await resolveName(nameStr);
        if (!res.ok) {
          setFocusToken(null);
          lastNameRef.current = "";
          return;
        }
        lastNameRef.current = nameStr;
        setFocusToken(res.token);
      } catch {
        setFocusToken(null);
        lastNameRef.current = "";
      }
    };

    const timer = setInterval(() => void tick(), POLL_MS);
    void tick();
    return () => clearInterval(timer);
  }, [sessionOk, pollName, resolveName]);

  const hasVideo = Boolean(focusToken);

  return (
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        background: "transparent",
        overflow: "hidden"
      }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          objectPosition: "center",
          background: "transparent",
          opacity: hasVideo ? 1 : 0,
          pointerEvents: "none"
        }}
      />
    </div>
  );
}
