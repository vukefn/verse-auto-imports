// From outside this module, take ProjectPathCache for project-declaration
// lookups: it owns the caching. ProjectPathScanner is what the cache rebuilds
// from - reach for it directly only to bypass the cache on purpose.
export { ProjectPathScanner } from "./ProjectPathScanner";
export { ProjectPathCache } from "./ProjectPathCache";
