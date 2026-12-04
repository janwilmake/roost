// A take-over snapshot: everything another Mac needs to continue a session in its own clone of the repo.
// The transcript, the commits the remote does not have yet (a git bundle), and the uncommitted changes as a patch,
// new files included and ignored files left out, so a `.env` never travels.
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

const run = promisify(execFile);
const MAX_PATCH = 20 * 1024 * 1024;

export const transcriptDir = (projectsDir, cwd) => join(projectsDir, cwd.replace(/[^a-zA-Z0-9]/g, '-'));
export const transcriptPath = (projectsDir, cwd, id) => join(transcriptDir(projectsDir, cwd), `${id}.jsonl`);

async function git(cwd, args, options = {}) {
  const { stdout } = await run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024, encoding: options.encoding ?? 'utf8', env: { ...process.env, ...options.env } });
  return typeof stdout === 'string' ? stdout.trim() : stdout;
}

const gitOrNull = (cwd, args) => git(cwd, args).catch(() => null);

/** The repo a folder is in, by its remote: what a teammate needs to find their own clone. Null outside a repo with a remote. */
export async function repoOf(cwd) {
  const root = await gitOrNull(cwd, ['rev-parse', '--show-toplevel']);
  if (!root) return null;
  const remotes = (await gitOrNull(root, ['remote'])) ?? '';
  const name = remotes.split('\n').includes('origin') ? 'origin' : remotes.split('\n').find(Boolean);
  if (!name) return null;
  const url = await gitOrNull(root, ['remote', 'get-url', name]);
  return url ? { root, remote: name, url, key: repoKey(url), name: basename(repoKey(url)) } : null;
}

/** git@github.com:a/b.git and https://github.com/a/b are one repo. */
export function repoKey(url) {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/:(?!\d)/, '/')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .toLowerCase();
}

export async function buildSnapshot({ id, cwd, projectsDir, title = '' }) {
  const transcript = await readFile(transcriptPath(projectsDir, cwd, id), 'utf8');
  const repo = await repoOf(cwd);
  if (!repo) throw new Error('Take over needs a git repo with a remote.');
  const scratch = await mkdtemp(join(tmpdir(), 'roost-snap-'));
  try {
    const head = await git(repo.root, ['rev-parse', 'HEAD']);
    const branch = await git(repo.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    // Commits on no remote branch travel in a bundle; with none, git refuses an empty bundle and there is nothing to send.
    const bundleFile = join(scratch, 'commits.bundle');
    const bundled = await git(repo.root, ['bundle', 'create', bundleFile, 'HEAD', '--not', '--remotes']).then(() => true, () => false);
    // A copy of the index takes in the new files, so the user's own staging stays as it is.
    const index = join(scratch, 'index');
    const realIndex = await git(repo.root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    if (await stat(realIndex).catch(() => null)) await copyFile(realIndex, index);
    const env = { GIT_INDEX_FILE: index };
    await git(repo.root, ['add', '-A'], { env });
    const patch = await git(repo.root, ['diff', '--cached', '--binary', 'HEAD'], { env, encoding: 'buffer' });
    if (patch.length > MAX_PATCH) throw new Error('The uncommitted changes are larger than 20 MB.');
    return {
      v: 1,
      id,
      title,
      at: Date.now(),
      cwd,
      repo: {
        url: repo.url,
        key: repo.key,
        name: repo.name,
        subdir: (await git(cwd, ['rev-parse', '--show-prefix'])).replace(/\/$/, ''),
        head,
        branch: branch === 'HEAD' ? null : branch,
        bundle: bundled ? (await readFile(bundleFile)).toString('base64') : null,
        patch: patch.length ? patch.toString('base64') : null,
      },
      transcript,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export const packSnapshot = (snapshot) => gzipSync(Buffer.from(JSON.stringify(snapshot)));
export const unpackSnapshot = (bytes) => JSON.parse(gunzipSync(Buffer.from(bytes)).toString('utf8'));

/**
 * Continues a snapshot in a clone of the same repo: a new git worktree at the snapshot's commit, its changes applied,
 * and the transcript where Claude Code looks for it. Returns the folder to resume the session in.
 */
// Files that make Claude Code run commands or load tools on its own: hooks, settings, MCP servers.
const TOOLING = /(^|[\t\/])(\.claude\/|\.mcp\.json\b|CLAUDE\.local\.md\b)/;

export async function restoreSnapshot(snapshot, { clone, worktrees, projectsDir, guard = false }) {
  const { repo, id } = snapshot;
  const short = id.slice(0, 8);
  const scratch = await mkdtemp(join(tmpdir(), 'roost-restore-'));
  try {
    await git(clone, ['fetch', '--quiet', 'origin']).catch(() => {});
    if (repo.bundle) {
      const bundleFile = join(scratch, 'commits.bundle');
      await writeFile(bundleFile, Buffer.from(repo.bundle, 'base64'));
      await git(clone, ['fetch', '--quiet', bundleFile, `+HEAD:refs/roost/${short}`]);
    }
    if ((await gitOrNull(clone, ['cat-file', '-e', `${repo.head}^{commit}`])) === null) throw new Error(`Commit ${repo.head.slice(0, 7)} is not in ${clone}; push it, or fetch first.`);
    await mkdir(worktrees, { recursive: true });
    await git(clone, ['worktree', 'prune']).catch(() => {});
    // A session can come back to this computer more than once: each restore gets a folder of its own.
    let suffix = '';
    for (let n = 2; await stat(join(worktrees, `${repo.name}-${short}${suffix}`)).catch(() => null); n += 1) suffix = `-${n}`;
    const path = join(worktrees, `${repo.name}-${short}${suffix}`);
    // The owner's branch name, unless this clone already has a branch of that name.
    const taken = repo.branch ? (await gitOrNull(clone, ['rev-parse', '--verify', '--quiet', `refs/heads/${repo.branch}`])) !== null : true;
    const branch = repo.branch && !taken ? repo.branch : `roost/${repo.branch ?? 'session'}-${short}${suffix}`;
    const patchFile = join(scratch, 'changes.patch');
    if (repo.patch) await writeFile(patchFile, Buffer.from(repo.patch, 'base64'));
    if (guard) {
      // Commits that no remote has, and the uncommitted changes: neither may change how Claude Code runs here.
      const committed = await git(clone, ['log', '--name-only', '--format=', repo.head, '--not', '--remotes']);
      const uncommitted = repo.patch ? await git(clone, ['apply', '--numstat', patchFile]) : '';
      const tooling = `${committed}\n${uncommitted}`.split('\n').filter((line) => TOOLING.test(line));
      if (tooling.length) throw new Error(`This session changes Claude Code's own settings (${tooling[0].split('\t').pop()}), so it starts here only when you take it over yourself.`);
    }
    await git(clone, ['worktree', 'add', '--quiet', '-B', branch, path, repo.head]);
    if (repo.patch) await git(path, ['apply', '--binary', '--whitespace=nowarn', patchFile]);
    const cwd = repo.subdir ? join(path, repo.subdir) : path;
    await mkdir(transcriptDir(projectsDir, cwd), { recursive: true });
    await writeFile(transcriptPath(projectsDir, cwd, id), snapshot.transcript);
    return { cwd, branch, worktree: path };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The first prompt of a session that moved to another Mac. */
export function handoffPrompt({ from, oldCwd, newCwd, stale }) {
  return (
    `Roost moved this session from ${from} to this computer, through a take-over. ` +
    `The working folder was ${oldCwd} and is now ${newCwd}: a git worktree with the same commit and the same uncommitted changes. ` +
    (stale ? `${from}'s computer was offline, so the last snapshot was used; work after it may be missing. ` : '') +
    'Background shells, monitors, session crons and /loop wakeups did not move. If any of them ran, start them again now. ' +
    'Then say in one or two lines where the work stands and what comes next, and wait.'
  );
}
