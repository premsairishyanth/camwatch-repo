# 🎥 CamWatch

Real-time webcam monitoring app — admin generates invite links, members share their webcam feed live.

## Quick Start

```bash
npm install
npm run dev
```

Then open: **http://localhost:3000**

---

## How It Works

### Admin Panel — `/admin`
1. Open `http://localhost:3000/admin`
2. Enter the admin password: **`admin123`**
3. Click **"Generate Link"** to create an invite link
4. Copy and share the link with a member
5. When the member turns on their camera, their live feed appears in the grid

### Member Page — `/member?token=...`
1. Open the link sent by admin
2. Enter your name
3. Click **"Turn On Camera"**
4. Your webcam is now streamed live to the admin

---

## Stack

| Layer | Tech |
|-------|------|
| Server | Node.js + Express |
| Real-time | Socket.IO (signaling) |
| Video | WebRTC (peer-to-peer) |
| Frontend | Vanilla HTML/CSS/JS |

---

## Configuration

### Change the admin password
In `src/server.js`, find:
```js
if (adminSecret !== "admin123") {
```
Replace `"admin123"` with your password.

### Change the port
```bash
PORT=8080 npm run dev
```

---

## Production Notes

- For internet-facing deployment, add a TURN server to the `ICE_SERVERS` config in both HTML files (required when WebRTC peers are behind strict NAT/firewalls)
- Replace the hardcoded admin secret with environment variables
- Tokens are stored in memory — they reset on server restart
