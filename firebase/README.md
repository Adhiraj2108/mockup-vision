# Accounts

Optional. Without the `VITE_ACCOUNT` setting there is no account button and the app never contacts Firebase.

One Google account may log in. Its History is kept in a Firebase project you own and shown on every computer it uses.

1. Create a Firebase project with Google login, Firestore and Storage. Add your site's address, with a final `/`, to the **Authorized redirect URIs** of the web client in Google Cloud credentials.
2. Paste `firestore.rules` and `storage.rules` in the Firebase console, with `OWNER_EMAIL` replaced by the address in lowercase. Do not commit the address.
3. Set your site's address in `cors.json`, then run `gcloud storage buckets update gs://BUCKET --cors-file=cors.json`.
4. Build with `VITE_ACCOUNT` set to one line of JSON: `{"apiKey":"","appId":"","projectId":"","storageBucket":"","clientId":""}`. These values identify the project and are visible in any web app. The rules decide who gets in. Never use a client secret or a service account key.

The hosts in the `vercel.json` Content-Security-Policy are the only ones the login and sync need.

## Checking the rules

Copy both rule files to a folder outside the repository, replace `OWNER_EMAIL` with `owner@example.com`, start the Auth, Firestore and Storage emulators there on their default ports with `--project demo-mockup`, then run `npm run test:rules`.
