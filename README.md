# ✦ Shootout Arena

A browser-based online multiplayer top-down shooting game for **2–4 players**. Create a private room, share its six-character code, and compete to be the last player standing.

## Features

- Create and join online rooms with a six-character code.
- Multiplayer lobby with player names and host indicator.
- Supports 2–4 players per room.
- Real-time player positions, aiming, bullets, health and scores using Firebase Realtime Database.
- Host-controlled match start and winner detection.
- Keyboard and mouse controls, with basic touch controls for mobile.
- Responsive dark arena interface.
- Deployable as a static website using GitHub Pages.

## Project files

| File | Purpose |
| --- | --- |
| \`index.html\` | Page structure and game screens |
| \`style.css\` | Responsive interface and visual styling |
| \`game.js\` | Firebase connection, rooms, player controls and game logic |

## 1. Firebase setup

The game uses Firebase Authentication and Realtime Database. Firebase is the multiplayer backend; GitHub Pages only hosts the static website.

1. Open the [Firebase Console](https://console.firebase.google.com/) and create a project.
2. Add a **Web app** to the project.
3. Copy the Firebase web configuration.
4. In **Authentication → Sign-in method**, enable **Anonymous**.
5. In **Realtime Database**, create a database and copy its database URL.
6. In the Firebase Authentication settings, add your published GitHub Pages domain to **Authorized domains** (for example, \`mayuresh1102.github.io\`).
7. Open \`game.js\` and replace the placeholder values in \`firebaseConfig\` with the values from your Firebase web app.

Example configuration shape:

\`\`\`js
const firebaseConfig = {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  databaseURL: "https://YOUR_DATABASE_NAME-default-rtdb.firebaseio.com",
  projectId: "YOUR_PROJECT_ID",
  storageBucket: "YOUR_PROJECT.appspot.com",
  messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
  appId: "YOUR_APP_ID"
};
\`\`\`

Use the exact \`databaseURL\` shown in your Firebase console; its hostname can vary by database region.

## 2. Realtime Database rules (prototype only)

For a quick private test, the following rules allow authenticated users to read and write room data:

\`\`\`json
{
  "rules": {
    "rooms": {
      "$roomId": {
        ".read": "auth != null",
        ".write": "auth != null"
      }
    }
  }
}
\`\`\`

**Security warning:** these are permissive prototype rules. Any signed-in user can read or modify any room. Do not use these rules for a public production game. Before a public launch, add room membership validation, restrict each player's writes to their own player record, validate game state on a trusted server, and add rate limits / abuse protection. Never put service-account credentials in browser code.

## 3. Run locally

Because the game uses JavaScript ES modules and Firebase browser SDK imports, run it from a local web server rather than opening the HTML file directly.

For example, with Python installed:

\`\`\`bash
python -m http.server 8000
\`\`\`

Then open [http://localhost:8000](http://localhost:8000).

## 4. Publish with GitHub Pages

1. Push \`index.html\`, \`style.css\`, \`game.js\` and \`README.md\` to the repository root.
2. In GitHub, open **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**.
4. Select the \`main\` branch and \`/(root)\` folder, then save.
5. Wait for the deployment to finish.

Your website URL will be:

\`https://mayuresh1102.github.io/shootout-arena/\`

## 5. How to play

1. Open the website on two to four devices or browser windows.
2. Enter a player name.
3. One player selects **Create a Room** and shares the room code.
4. Other players enter that code and select **Join Room**.
5. The host starts the match when at least two players are in the lobby.
6. Move with **WASD** or the **arrow keys**.
7. Aim with the mouse and click to shoot. On touch devices, drag to move and tap to shoot.
8. Reduce opponents' health to zero. The last surviving player wins.

## Current prototype limitations

- This is a learning/demo prototype, not a cheat-resistant competitive game.
- The host browser advances bullet simulation; if the host disconnects, the match may stop progressing.
- Client-side player movement and the permissive starter database rules can be manipulated.
- Reconnection, host migration, matchmaking, anti-cheat, server-authoritative movement and production-grade validation are not implemented.
- Firebase usage is subject to your project's quotas and billing configuration.

## Tech stack

- HTML5
- CSS3
- JavaScript ES modules
- Firebase Authentication (anonymous sign-in)
- Firebase Realtime Database
- GitHub Pages

## License

No license has been specified yet. Add a license file if you want to define reuse and distribution permissions.
