# Family Hub helper (Cloudflare Worker)

A small free program that lets the Family Hub app sync between devices and show Apple Calendar events.

## Setup (about 10 minutes, all in the browser)

1. Sign up free at https://dash.cloudflare.com/sign-up.
2. **Storage:** in the left menu, open **Storage & databases → Workers KV** and tap **Create** (name it `familyhub`).
3. **The program:** open **Compute → Workers & Pages → Create → Start with Hello World**, name it `family-hub`, tap **Deploy**, then **Edit code**. Delete everything in `worker.js`, paste in the contents of [worker.js](worker.js), and tap **Deploy**.
4. **Connect storage:** back on the worker, open **Bindings → Add binding → KV namespace**. Variable name: `HUB`. Namespace: `familyhub`. Save (and deploy if asked).
5. Copy the worker's address (it looks like `https://family-hub.<name>.workers.dev`).
6. In the Family Hub app on your **main** iPad: Settings → Sync between devices → paste the address → **Connect**.
7. On every other device: copy the **device code** from the main iPad's Settings and paste it into the same box.

Then add your iCloud calendar links under Settings → Apple Calendar.

## What it stores

Each family's data is stored under a random family code that only your devices know. Free limits: 100,000 reads and 1,000 saves a day, which is plenty for a family.
