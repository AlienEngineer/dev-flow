const trailer = 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>';
const paths = (output) => output.split('\0').filter(Boolean);
const conflictResolutionAttempts = 3;

export async function integrate({ run, git, gh, initialHead, sourceDirectory, sourceIsBare = false, commitMessage, resolveConflicts, now, isClosed, onStepStart = async () => {}, onStepComplete = async () => {}, onStepFailure = async () => {} }) {
  const [commit, merge, push, createPr, mergePr, pullMain] = run.integration;
  let base = run.baseBranch;
  let current = run.integration.find((task) => !['done', 'skipped'].includes(task.status)) ?? commit;
  const worktree = run.cwd;

  async function start(task, cwd = worktree, expectedBranch = run.branch) {
    current = task;
    task.startedAt = now();
    task.status = 'running';
    await onStepStart(task);
    if (isClosed()) throw new Error('Dev Flow is shutting down.');
    const branch = (await git(cwd, ['branch', '--show-current'], task)).trim();
    if (branch !== expectedBranch) throw new Error(`Expected branch ${expectedBranch}, found ${branch || '(detached)'}.`);
  }

  async function finish(task) {
    task.finishedAt = now();
    task.status = 'done';
    await onStepComplete(task);
  }

  async function validatePrUrl(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('GitHub CLI did not return a valid pull request URL.');
    }
    if (!['https:', 'http:'].includes(parsed.protocol)) {
      throw new Error('GitHub CLI returned a pull request URL with an unsupported protocol.');
    }
    return parsed.href;
  }

  async function finishMerge(mergeStart, mergeTarget, conflicts, stagedBefore) {
    if (conflicts.length) {
      let previousFailure = '';
      for (let attempt = 1; attempt <= conflictResolutionAttempts; attempt++) {
        try {
          const resolution = await resolveConflicts(conflicts, previousFailure);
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
          const markers = await conflictMarkers(conflicts);
          if (markers) {
            const error = new Error(`Unresolved conflict markers remain:\n${markers}`);
            if (resolution?.status === 'blocked') {
              error.message = `${resolution.summary}\n${error.message}`;
              error.question = resolution.question;
              error.options = resolution.options;
            }
            throw error;
          }
          await git(worktree, ['add', '--', ...conflicts], merge);
          await git(worktree, ['diff', '--cached', '--check'], merge);
          break;
        } catch (error) {
          if (isClosed() || error.question || attempt === conflictResolutionAttempts) throw error;
          previousFailure = `Conflict resolution attempt ${attempt} failed: ${error.message}`;
        }
      }
    }
    if (await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], merge)) {
      throw new Error('Unresolved merge conflicts remain.');
    }
    await git(worktree, ['-c', 'core.editor=true', 'merge', '--continue'], merge);
  }

  async function conflictMarkers(conflicts) {
    try {
      return await git(worktree, [
        'grep', '--no-index', '-n', '-E', '^(<{7}|={7}|>{7})( |$)', '--', ...conflicts,
      ], merge);
    } catch (error) {
      if (error.code === 1) return '';
      throw error;
    }
  }

  try {
    if (commit.status !== 'done') {
      if (typeof commitMessage !== 'string' || !commitMessage.trim() || commitMessage.length > 72 || /[\r\n\x00-\x1f]/.test(commitMessage)) {
        throw new Error('Implementation did not provide a valid commit message.');
      }
      await start(commit);
      const head = (await git(worktree, ['rev-parse', 'HEAD'], commit)).trim();
      if (head !== initialHead) {
        const parent = (await git(worktree, ['rev-parse', 'HEAD^'], commit)).trim();
        const subject = (await git(worktree, ['log', '-1', '--format=%s'], commit)).trim();
        if (parent !== initialHead || subject !== commitMessage.trim() ||
            await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], commit)) {
          throw new Error('Implementation changed HEAD; refusing to commit.');
        }
      } else {
        if (await git(worktree, ['diff', '--cached', '--name-only', '-z'], commit)) {
          throw new Error('The index contains pre-staged changes; refusing to commit.');
        }
        if (!(await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], commit))) {
          throw new Error('Implementation produced no changes to commit.');
        }
        await git(worktree, ['add', '-A'], commit);
        await git(worktree, ['commit', '-m', commitMessage.trim(), '-m', trailer], commit);
        if (await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], commit)) {
          throw new Error('Worktree is not clean after committing.');
        }
      }
      await finish(commit);
    }

    let integratedHead;
    if (merge.status !== 'done') {
      await start(merge);
      const remoteHead = await git(worktree, ['ls-remote', '--symref', 'origin', 'HEAD'], merge);
      const match = remoteHead.match(/^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/m);
      if (!match) throw new Error('Could not determine the origin default branch.');
      base = match[1];
      if (base === run.branch) throw new Error('The working branch is the origin default branch.');
      if (!sourceIsBare) {
        const sourceBranch = (await git(sourceDirectory, ['branch', '--show-current'], merge)).trim();
        if (sourceBranch !== base) throw new Error(`The original checkout must be on ${base} before integration.`);
        if (await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], merge)) {
          throw new Error('The original checkout is not clean; refusing to integrate.');
        }
      }
      await git(worktree, ['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`], merge);
      const mergeStart = (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim();
      let mergeTarget = (await git(worktree, ['rev-parse', `refs/remotes/origin/${base}`], merge)).trim();
      const mergeHead = await git(worktree, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], merge).catch((error) => {
        if (error.code === 1) return '';
        throw error;
      });
      if (mergeHead.trim()) {
        mergeTarget = mergeHead.trim();
        const conflicts = paths(await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], merge));
        const stagedBefore = new Set(paths(await git(worktree, ['diff', '--cached', '--name-only', '-z'], merge)));
        await finishMerge(mergeStart, mergeTarget, conflicts, stagedBefore);
      } else {
        try {
          await git(worktree, ['merge', '--no-edit', '-m', `Merge origin/${base} into ${run.branch}\n\n${trailer}`, `refs/remotes/origin/${base}`], merge);
        } catch (error) {
          const conflicts = paths(await git(worktree, ['diff', '--name-only', '--diff-filter=U', '-z'], merge));
          if (!conflicts.length) throw error;
          const stagedBefore = new Set(paths(await git(worktree, ['diff', '--cached', '--name-only', '-z'], merge)));
          await finishMerge(mergeStart, mergeTarget, conflicts, stagedBefore);
        }
      }
      if (await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], merge)) {
        throw new Error('Worktree is not clean after merging.');
      }
      integratedHead = (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim();
      run.baseBranch = base;
      await finish(merge);
    } else {
      base ??= run.baseBranch;
      integratedHead = (await git(worktree, ['rev-parse', 'HEAD'], merge)).trim();
    }

    if (push.status !== 'done') {
      await start(push);
      if ((await git(worktree, ['rev-parse', 'HEAD'], push)).trim() !== integratedHead ||
          await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], push)) {
        throw new Error('Worktree changed after merging; refusing to push.');
      }
      await git(worktree, ['push', '-u', 'origin', `HEAD:refs/heads/${run.branch}`], push);
      const head = (await git(worktree, ['rev-parse', 'HEAD'], push)).trim();
      const remote = (await git(worktree, ['ls-remote', '--heads', 'origin', `refs/heads/${run.branch}`], push)).trim().split(/\s+/)[0];
      if (remote !== head) throw new Error('Remote branch does not match the pushed commit.');
      await finish(push);
    }

    if (createPr.status !== 'done') {
      await start(createPr);
      if (!run.pullRequestUrl) {
        let output;
        try {
          output = await gh(worktree, ['pr', 'create', '--base', base, '--head', run.branch, '--fill'], createPr);
        } catch (createError) {
          try {
            const existing = JSON.parse(await gh(worktree, ['pr', 'view', run.branch, '--json', 'url'], createPr));
            run.pullRequestUrl = await validatePrUrl(existing.url);
          } catch (lookupError) {
            throw new AggregateError([createError, lookupError], 'Could not create or find the pull request.');
          }
        }
        if (!run.pullRequestUrl) {
          const createdPr = output.trim();
          const prUrl = createdPr.split(/\r?\n/).at(-1);
          run.pullRequestUrl = await validatePrUrl(prUrl);
        }
      }
      await finish(createPr);
    }

    if (mergePr.status !== 'done') {
      const recoveringMerge = mergePr.status !== 'pending' || (mergePr.startedAt !== null && mergePr.startedAt !== undefined);
      await start(mergePr);
      let isMerged = false;
      if (recoveringMerge) {
        const state = JSON.parse(await gh(worktree, ['pr', 'view', run.pullRequestUrl, '--json', 'mergedAt'], mergePr));
        isMerged = Boolean(state.mergedAt);
      }
      if (!isMerged) {
        try {
          await gh(worktree, ['pr', 'checks', '--watch', '--interval', '10', run.pullRequestUrl], mergePr);
        } catch (error) {
          const output = [error?.message, error?.stdout, error?.stderr]
            .filter((value) => typeof value === 'string')
            .join('\n');
          if (!/\bno checks reported\b/i.test(output)) throw error;
        }
        await gh(worktree, ['pr', 'merge', run.pullRequestUrl, '--merge'], mergePr);
      }
      await finish(mergePr);
    }

    if (!['done', 'skipped'].includes(pullMain.status)) {
      if (sourceIsBare) {
        current = pullMain;
        pullMain.startedAt = now();
        pullMain.status = 'running';
        await onStepStart(pullMain);
        pullMain.output += 'Skipped: a bare repository has no checked-out default branch to pull.\n';
        pullMain.finishedAt = now();
        await onStepComplete(pullMain, 'skipped');
      } else {
        await start(pullMain, sourceDirectory, base);
        if (await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pullMain)) {
          throw new Error('The original checkout is not clean; refusing to pull the default branch.');
        }
        await git(sourceDirectory, ['pull', '--ff-only', 'origin', base], pullMain);
        if ((await git(sourceDirectory, ['branch', '--show-current'], pullMain)).trim() !== base ||
            await git(sourceDirectory, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], pullMain)) {
          throw new Error('The original checkout changed while pulling the default branch.');
        }
        await finish(pullMain);
      }
    }
  } catch (error) {
    current.finishedAt = now();
    current.status = isClosed() ? 'stopped' : 'failed';
    current.output += `\nError: ${error.message}\n`;
    await onStepFailure(current, error);
  }
}
