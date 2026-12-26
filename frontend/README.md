# CodeVision.ai web app

The browser workspace: Next.js (App Router), React, TypeScript, Tailwind CSS and Monaco Editor.

```bash
npm install
npm run dev
```

Open <http://localhost:3000> (not `127.0.0.1`: the session cookie is set for `localhost`).

- Without `NEXT_PUBLIC_API_URL` it runs on sample data with a mock sign-in, and needs no backend.
- With `NEXT_PUBLIC_API_URL=http://localhost:8000` in `.env.local` it uses the API ([backend/README.md](../backend/README.md)).

Every component talks to the API through one module, `src/services/api.ts`. The folder structure is in
[docs/03-TECHNICAL.md](../docs/03-TECHNICAL.md#2-frontend-architecture), the design in [docs/02-DESIGN.md](../docs/02-DESIGN.md).

| Command | What it does |
|---|---|
| `npm run lint`, `npm run typecheck` | ESLint and TypeScript |
| `npm run check` | The project's own checks: sample data, contrast, text sizes, and that a live build contains no sample data. Needs Node 22.18 or newer |
| `npm run test:e2e` | The Playwright suite, on its own dev server with sample data |
| `npm run test:e2e:prod` | The same suite on a production build, as CI runs it |
| `npm run settings:sync` | Regenerates the files made from the settings registry |
