const trailer = 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>';
const paths = (output) => output.split('\0').filter(Boolean);

export async function integrate({ run, git, gh, initialHead, sourceDirectory, commitMessage, resolveConflicts, now, isClosed }) {
  const [commit, merge, push, createPr, mergePr, pullMain] = run.integration;
  let base;
  let current = commit;
  const worktree = run.cwd;
  async function start(task, cwd = worktree, expectedBranch = run.branch) {
    current = task;
    task.startedAt = now();
    task.status = 'running';
    if (isClosed()) throw new Error('Dev Flow is shutting down.');
    const branch = (await git(cwd, ['branch', '--show-current'], task)).trim();
    if (branch !== expectedBranch) throw new Error(`Expected branch ${expectedBranch}, found ${branch || '(detached)'}.`);
  }
  function finish(task) {
    task.finishedAt = now();
    task.status = 'done';
  }

  try {
    await start(commit);
    if ((await git(worktree, ['rev-parse', 'HEAD'], commit)).trim() !== initialHead) {
      throw new Error('Implementation changed HEAD; refusing to commit.');
    }
    if (await git(worktree, ['diff', '--cached', '--name-only', '-z'], commit)) {
      throw new Error('The index contains pre-staged changes; refusing to commit.');
    }
    if (!(await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], commit))) {
      throw new Error('Implementation produced no changes to commit.');
    }
    if (typeof commitMessage !== 'string' || !commitMessage.trim() || commitMessage.length > 72 || /[\r\n\x00-\x1f]/.test(commitMessage)) {
      throw new Error('Implementation did not provide a valid commit message.');
    }
    await git(worktree, ['add', '-A'], commit);
    await git(worktree, ['commit', '-m', commitMessage.trim(), '-m', trailer], commit);
    if (await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], commit)) {
      throw new Error('Worktree is not clean after committing.');
    }
    finish(commit);

    await start(merge);
    const remoteHead = await git(worktree, ['ls-remote', '--symref', 'origin', 'HEAD'], merge);
    const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
    if (!match) throw new Error('Could not determine the origin default branch.');
    base = match[1];
    await git(worktree, ['check-ref-format', '--branch', base], merge);
    if (base === run.branch) throw new Error('The working branch is the origin default branch.');
    const sourceBranch = (await git(sourceDirectory, ['branch', '--show-current'], merge)).trim();
    if (sourceBranch !== base) throw new Error(`The original checkout must be on ${base} before integration.`);
    if (await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], merge)) {
      throw new Error('The original checkout is not clean; refusing to integrate.');
    }
    await git(worktree, ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], merge);
    const mergeStart = (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim();
    const mergeTarget = (await git(worktree, ['rev-parse', `refs/remotes/origin/${base}`], merge)).trim();
    try {
      await git(worktree, ['merge', '--no-edit', '-m', `Merge origin/${base} into ${run.branch}\n\n${trailer}`, `refs/remotes/origin/${base}`], merge);
    } catch (error) {
      const conflicts = paths(await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], merge));
      if (!conflicts.length) throw error;
      const stagedBefore = new Set(paths(await git(worktree, ['diff', '--cached', '--name-only', '-z'], merge)));
      await resolveConflicts(conflicts);
      if ((await git(worktree, ['branch', '--show-current'], merge)).trim() !== run.branch ||
          (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim() !== mergeStart ||
          (await git(worktree, ['rev-parse', '--verify', 'MERGE_HEAD'], merge)).trim() !== mergeTarget) {
        throw new Error('Conflict resolution changed the branch or merge state.');
      }
      const unstaged = paths(await git(worktree, ['diff', '--name-only', '-z'], merge));
      const untracked = paths(await git(worktree, ['ls-files', '--others', '--exclude-standard', '-z'], merge));
      const staged = paths(await git(worktree, ['diff', '--cached', '--name-only', '-z'], merge));
      if ([...unstaged, ...untracked].some((path) => !conflicts.includes(path)) ||
          staged.some((path) => !stagedBefore.has(path) && !conflicts.includes(path))) {
        throw new Error('Conflict resolution changed unrelated files.');
      }
      await git(worktree, ['add', '--', ...conflicts], merge);
      if (await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], merge)) {
        throw new Error('Unresolved merge conflicts remain.');
      }
      await git(worktree, ['diff', '--cached', '--check'], merge);
      await git(worktree, ['-c', 'core.editor=true', 'merge', '--continue'], merge);
    }
    if (await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], merge)) {
      throw new Error('Worktree is not clean after merging.');
    }
    const integratedHead = (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim();
    finish(merge);

    await start(push);
    if ((await git(worktree, ['rev-parse', 'HEAD'], push)).trim() !== integratedHead ||
        await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], push)) {
      throw new Error('Worktree changed after merging; refusing to push.');
    }
    await git(worktree, ['push', '-u', 'origin', `HEAD:refs/heads/${run.branch}`], push);
    const head = (await git(worktree, ['rev-parse', 'HEAD'], push)).trim();
    const remote = (await git(worktree, ['ls-remote', '--heads', 'origin', `refs/heads/${run.branch}`], push)).trim().split(/\s+/)[0];
    if (remote !== head) throw new Error('Remote branch does not match the pushed commit.');
    finish(push);

    await start(createPr);
    const createdPr = (await gh(worktree, ['pr', 'create', '--base', base, '--head', run.branch, '--fill'], createPr)).trim();
    const prUrl = createdPr.split(/\r?\n/).at(-1);
    let parsedPrUrl;
    try {
      parsedPrUrl = new URL(prUrl);
    } catch {
      throw new Error('GitHub CLI did not return a valid pull request URL.');
    }
    if (!['https:', 'http:'].includes(parsedPrUrl.protocol)) {
      throw new Error('GitHub CLI returned a pull request URL with an unsupported protocol.');
    }
    finish(createPr);

    await start(mergePr);
    try {
      await gh(worktree, ['pr', 'checks', '--watch', '--interval', '10', prUrl], mergePr);
    } catch (error) {
      const output = [error?.message, error?.stdout, error?.stderr]
        .filter((value) => typeof value === 'string')
        .join('\n');
      if (!/\bno checks reported\b/i.test(output)) throw error;
    }
    await gh(worktree, ['pr', 'merge', prUrl, '--merge'], mergePr);
    finish(mergePr);

    await start(pullMain, sourceDirectory, base);
    if (await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pullMain)) {
      throw new Error('The original checkout is not clean; refusing to pull the default branch.');
    }
    await git(sourceDirectory, ['pull', '--ff-only', 'origin', base], pullMain);
    if ((await git(sourceDirectory, ['branch', '--show-current'], pullMain)).trim() !== base ||
        await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pullMain)) {
      throw new Error('The original checkout changed while pulling the default branch.');
    }
    finish(pullMain);
  } catch (error) {
    current.finishedAt = now();
    current.status = 'failed';
    current.output += `\nError: ${error.message}\n`;
  }
}
