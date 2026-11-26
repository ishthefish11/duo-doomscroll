# duoscroll

Doomscroll TikTok with one other person.

- **Live** — each of you shares your own logged-in TikTok tab; both feeds show side by side with sound. Sharing needs Chrome or Edge on a computer; phones can watch.
- **Queue** — paste TikTok links and watch the same video at the same second.
- Reactions, chat, pokes, hearts.

The video in Live mode travels directly between the two browsers. The server only keeps rooms and relays small messages; it has no dependencies.

## Run it locally

```
node server.js
```

Then open http://localhost:3000 (on Windows you can double-click `start.bat`).

## Host it on Render

1. Push this folder to a GitHub repository.
2. On render.com choose **New → Blueprint**, pick the repository, and apply. `render.yaml` sets everything up.
3. Open the `onrender.com` address Render gives you and share it.

On the free plan the app sleeps after about 15 minutes without visitors and takes up to a minute to wake. Rooms are kept in memory, so they are gone after a sleep or restart.
