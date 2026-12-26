// What @/mocks resolves to in a live build (next.config.ts): the names services/api.ts reads from the seed, with no fixtures.
// Every use is mock-only and never runs there. A new name used from the seed fails the live build until it is added here.
export const account = undefined;
export const activity = undefined;
export const approvedFixes = undefined;
export const dashboardBaseline = undefined;
export const files = undefined;
export const findings = undefined;
export const githubRepos = undefined;
export const history = undefined;
export const notifications = undefined;
export const orgDirectory = undefined;
export const publicRepos = undefined;
export const queue = undefined;
export const repos = undefined;
export const resolvedSecurityFindings = undefined;
export const shopfront = undefined;
export const synthesize = undefined;
export const user = undefined;
