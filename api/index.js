// Vercel serverless function: every /api/* and /mcp request is rewritten here (see vercel.json).
// The app itself is compiled from src/ into dist/ by the build step.
export { default } from '../dist/serverless.js';
