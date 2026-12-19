// Scrub inherited Git hook env vars so temporary-repo tests cannot mutate the parent checkout
// when Vitest runs inside pre-commit or pre-push hooks.
for (const key of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_PREFIX",
]) {
  delete process.env[key];
}
