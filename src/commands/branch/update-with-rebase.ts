import { API, ForcePushMode, Repository } from '@haerphi/vscode-git-api-types';
import * as vscode from 'vscode';
import { getRootBranches } from '../../config';
import { BranchesProvider, BranchLeaf } from '../../git/branches-provider';
import { GitError, runGit } from '../../git/git-exec';
import { withGitProgress } from '../../git/git-progress';
import {
    BaseDetection,
    CommitLine,
    detectOldBase,
    hasTrackedChanges,
    isRebaseInProgress,
    listCommits,
    parentConfigKey,
    readParents,
    remoteForParent,
    ResolvedParent,
    resolveParentRef,
    suggestParent,
} from '../../git/parent-rebase';
import { ModalButton } from '../../types/modal';
import { ConfirmModal } from '../../ui/ConfirmModal';
import { ConflictPanel } from '../../ui/ConflictPanel';
import { getRepo } from '../utils';

/**
 * Mise à jour lancée mais interrompue par des conflits. Persistée dans le workspaceState
 * pour que « Continuer » / « Passer le commit » puissent terminer le travail (vérification,
 * retour sur la branche d'origine, proposition de push) même après un rechargement de fenêtre.
 */
interface PendingUpdate {
    branch: string;
    parentRef: string;
    remote: string | undefined;
    expected: number;
    originalBranch: string | undefined;
}

const PENDING_KEY = 'haerphi-yorgit.pendingParentRebase';

/** Au-delà, une détection retombée sur le merge-base est suspecte : le parent a sans doute été réécrit. */
const SUSPICIOUS_COMMIT_COUNT = 30;

/** Nombre de commits listés dans les modales — au-delà, on résume. */
const MAX_LISTED = 40;

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function formatCommitList(commits: CommitLine[]): string {
    const lines = commits.slice(0, MAX_LISTED).map(c => `${c.sha}  ${c.subject}`);
    if (commits.length > MAX_LISTED) {
        lines.push(vscode.l10n.t('… and {0} more', commits.length - MAX_LISTED));
    }
    return lines.join('\n');
}

async function isAncestor(gitPath: string, cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    try {
        await runGit(gitPath, ['merge-base', '--is-ancestor', ancestor, descendant], cwd, { quiet: true });
        return true;
    } catch {
        return false;
    }
}

async function shortSha(gitPath: string, cwd: string, ref: string): Promise<string> {
    return (await runGit(gitPath, ['rev-parse', '--short', ref], cwd, { quiet: true })).trim();
}

/**
 * Demande la branche parente via une QuickPick et l'enregistre dans
 * `git config branch.<branche>.parent`. La suggestion par défaut est la branche distante
 * la plus proche (merge-base le plus récent).
 */
async function pickParent(
    gitApi: API,
    repo: Repository,
    branch: string,
    current: string | undefined,
): Promise<string | undefined> {
    const cwd = repo.rootUri.fsPath;
    const [locals, remotes, suggested] = await Promise.all([
        repo.getBranches({ remote: false }),
        repo.getBranches({ remote: true }),
        suggestParent(gitApi.git.path, cwd, branch).catch(() => undefined),
    ]);

    const names = new Set<string>();
    for (const b of locals) {
        if (b.name) {
            names.add(b.name);
        }
    }
    for (const b of remotes) {
        // Ref distante "origin/feature" → nom de branche "feature" : le parent est stocké
        // sans préfixe de remote, la résolution choisit ensuite origin/<parent>.
        if (b.name && b.remote && b.name.startsWith(`${b.remote}/`)) {
            const short = b.name.slice(b.remote.length + 1);
            if (short !== 'HEAD') {
                names.add(short);
            }
        }
    }
    names.delete(branch);

    const ordered = [...names].sort((a, b) => a.localeCompare(b));
    const first = current ?? suggested;
    if (first && names.has(first)) {
        ordered.splice(ordered.indexOf(first), 1);
        ordered.unshift(first);
    }

    const items: vscode.QuickPickItem[] = ordered.map(name => ({
        label: name,
        description:
            name === current
                ? vscode.l10n.t('current parent')
                : name === suggested
                  ? vscode.l10n.t('suggested — closest remote branch')
                  : undefined,
    }));

    const picked = await vscode.window.showQuickPick(items, {
        title: vscode.l10n.t('Parent branch of "{0}"', branch),
        placeHolder: vscode.l10n.t('Branch that "{0}" was created from and must stay up to date with', branch),
    });
    if (!picked) {
        return undefined;
    }

    try {
        await repo.setConfig(parentConfigKey(branch), picked.label);
    } catch (err) {
        vscode.window.showErrorMessage(vscode.l10n.t('Could not save the parent branch: {0}', errorMessage(err)));
        return undefined;
    }
    return picked.label;
}

interface Plan {
    branch: string;
    parent: ResolvedParent;
    root: boolean;
    detection: BaseDetection;
}

function rebaseArgs(plan: Plan, autostash: boolean): string[] {
    const stash = autostash ? ['--autostash'] : [];
    if (plan.root && plan.detection.reason !== 'manual') {
        return ['rebase', '--rebase-merges', ...stash, plan.parent.ref, plan.branch];
    }
    return ['rebase', ...stash, '--onto', plan.parent.ref, plan.detection.oldBase, plan.branch];
}

/** Retourne un avertissement quand la détection paraît douteuse, sinon undefined. */
function doubtFor(plan: Plan): string | undefined {
    const { detection, parent, root } = plan;
    if (detection.commits.length === 0) {
        return vscode.l10n.t(
            'No commit specific to the branch was found: it would simply be moved onto {0}. Check the base before continuing.',
            parent.ref,
        );
    }
    if (!root && detection.reason === 'merge-base' && detection.commits.length > SUSPICIOUS_COMMIT_COUNT) {
        return vscode.l10n.t(
            '{0} commits is more than usual: if "{1}" was rewritten, its old commits were not recognized. Check the list or choose the base manually.',
            detection.commits.length,
            parent.name,
        );
    }
    return undefined;
}

async function describeBase(gitPath: string, cwd: string, plan: Plan): Promise<string> {
    const sha = await shortSha(gitPath, cwd, plan.detection.oldBase);
    switch (plan.detection.reason) {
        case 'rewritten-parent':
            return plan.detection.matchedByPatchId
                ? vscode.l10n.t(
                      'Old base: {0} — last commit of the former "{1}", recognized by its content (patch-id).',
                      sha,
                      plan.parent.name,
                  )
                : vscode.l10n.t(
                      'Old base: {0} — last commit of the former "{1}" (rewritten since).',
                      sha,
                      plan.parent.name,
                  );
        case 'merge-commit':
            return vscode.l10n.t('Old base: {0} — merge commit, commits above it are replayed.', sha);
        case 'manual':
            return vscode.l10n.t('Old base: {0} — chosen manually.', sha);
        default:
            return vscode.l10n.t('Old base: {0} — merge-base with {1} (parent not rewritten).', sha, plan.parent.ref);
    }
}

async function askManualBase(gitApi: API, repo: Repository, plan: Plan): Promise<string | undefined> {
    const cwd = repo.rootUri.fsPath;
    const value = await vscode.window.showInputBox({
        title: vscode.l10n.t('Old base of "{0}"', plan.branch),
        prompt: vscode.l10n.t(
            'Commit (SHA, tag, ref…) just below the first commit of the branch — it is excluded from the replay.',
        ),
        value: await shortSha(gitApi.git.path, cwd, plan.detection.oldBase),
        validateInput: v => (v.trim() ? undefined : vscode.l10n.t('The value cannot be empty')),
    });
    if (!value) {
        return undefined;
    }
    let sha: string;
    try {
        sha = (
            await runGit(gitApi.git.path, ['rev-parse', '--verify', `${value.trim()}^{commit}`], cwd, { quiet: true })
        ).trim();
    } catch {
        vscode.window.showErrorMessage(vscode.l10n.t('"{0}" is not a valid commit.', value));
        return undefined;
    }
    if (!(await isAncestor(gitApi.git.path, cwd, sha, plan.branch))) {
        vscode.window.showErrorMessage(vscode.l10n.t('"{0}" is not an ancestor of "{1}".', value, plan.branch));
        return undefined;
    }
    return sha;
}

/** Aperçu bloquant : retourne true si l'utilisateur confirme, en le laissant corriger la base au besoin. */
async function confirmPlan(
    gitApi: API,
    repo: Repository,
    context: vscode.ExtensionContext,
    plan: Plan,
): Promise<boolean> {
    const cwd = repo.rootUri.fsPath;
    for (;;) {
        const warnings: string[] = [];
        const doubt = doubtFor(plan);
        if (doubt) {
            warnings.push(doubt);
        }
        if (plan.parent.localDiffers) {
            warnings.push(
                vscode.l10n.t(
                    'Local "{0}" differs from {1}: the update uses {1}. If you just updated "{0}", push it first.',
                    plan.parent.name,
                    plan.parent.ref,
                ),
            );
        }

        const count = plan.detection.commits.length;
        const detail = [
            await describeBase(gitApi.git.path, cwd, plan),
            `git ${rebaseArgs(plan, false).join(' ')}`,
            '',
            formatCommitList(plan.detection.commits),
        ].join('\n');

        const result = await ConfirmModal.show(
            context,
            {
                title: vscode.l10n.t('Update "{0}" with a rebase', plan.branch),
                message:
                    count === 1
                        ? vscode.l10n.t('1 commit will be replayed onto {0}', plan.parent.ref)
                        : vscode.l10n.t('{0} commits will be replayed onto {1}', count, plan.parent.ref),
                detail,
                warning: warnings.length > 0 ? warnings.join('\n\n') : undefined,
                buttons: [
                    { label: vscode.l10n.t('Cancel'), value: 'cancel', variant: 'secondary' },
                    { label: vscode.l10n.t('Choose Base…'), value: 'base', variant: 'secondary' },
                    { label: vscode.l10n.t('Continue'), value: 'confirm', variant: 'primary' },
                ],
            },
            'update-with-rebase',
        );

        if (!result || result.button === 'cancel') {
            return false;
        }
        if (result.button === 'confirm') {
            return true;
        }

        const manual = await askManualBase(gitApi, repo, plan);
        if (manual) {
            plan.detection = {
                ...plan.detection,
                oldBase: manual,
                reason: 'manual',
                matchedByPatchId: false,
                commits: await listCommits(gitApi.git.path, cwd, `${manual}..${plan.branch}`),
            };
        }
    }
}

async function isRerereEnabled(gitPath: string, cwd: string): Promise<boolean> {
    try {
        const out = await runGit(gitPath, ['config', '--get', '--bool', 'rerere.enabled'], cwd, { quiet: true });
        return out.trim() === 'true';
    } catch {
        return false;
    }
}

async function reportConflicts(gitApi: API, repo: Repository, context: vscode.ExtensionContext): Promise<void> {
    const cwd = repo.rootUri.fsPath;
    await withGitProgress(() => repo.status());
    const conflicted = repo.state.mergeChanges;

    const resolveLabel = vscode.l10n.t('Resolve Conflicts');
    const rerereLabel = vscode.l10n.t('Enable rerere');
    const buttons: string[] = [];
    if (conflicted.length > 0) {
        buttons.push(resolveLabel);
    }
    // rerere mémorise chaque résolution : utile ici car la même branche est rebasée à
    // chaque mise à jour du parent, souvent avec les mêmes conflits.
    if (!(await isRerereEnabled(gitApi.git.path, cwd))) {
        buttons.push(rerereLabel);
    }

    const action = await vscode.window.showWarningMessage(
        vscode.l10n.t(
            'The rebase stopped on conflicts ({0} file(s)). Resolve them, then use Continue, Skip Commit or Abort in the Changes view.',
            conflicted.length,
        ),
        ...buttons,
    );
    if (action === resolveLabel && conflicted.length > 0) {
        ConflictPanel.show(context, gitApi, conflicted[0].uri.fsPath);
    } else if (action === rerereLabel) {
        try {
            await runGit(gitApi.git.path, ['config', 'rerere.enabled', 'true'], cwd);
            vscode.window.showInformationMessage(
                vscode.l10n.t('rerere enabled: git will reuse your conflict resolutions in future rebases.'),
            );
        } catch (err) {
            vscode.window.showErrorMessage(vscode.l10n.t('Could not enable rerere: {0}', errorMessage(err)));
        }
    }
}

/** Vérification après coup + retour sur la branche d'origine + proposition de push. */
async function finalize(
    gitApi: API,
    repo: Repository,
    context: vscode.ExtensionContext,
    pending: PendingUpdate,
): Promise<void> {
    const cwd = repo.rootUri.fsPath;
    const gitPath = gitApi.git.path;

    let own: CommitLine[] = [];
    let onTop = false;
    try {
        own = await listCommits(gitPath, cwd, `${pending.parentRef}..${pending.branch}`);
        onTop = await isAncestor(gitPath, cwd, pending.parentRef, pending.branch);
    } catch (err) {
        vscode.window.showErrorMessage(vscode.l10n.t('Could not verify the result: {0}', errorMessage(err)));
    }

    if (pending.originalBranch && pending.originalBranch !== pending.branch) {
        try {
            await runGit(gitPath, ['switch', pending.originalBranch], cwd);
        } catch (err) {
            vscode.window.showWarningMessage(
                vscode.l10n.t('Could not switch back to "{0}": {1}', pending.originalBranch, errorMessage(err)),
            );
        }
    }
    await withGitProgress(() => repo.status());

    const warnings: string[] = [];
    if (!onTop) {
        warnings.push(vscode.l10n.t('"{0}" is not on top of {1}.', pending.branch, pending.parentRef));
    }
    if (own.length !== pending.expected) {
        warnings.push(
            vscode.l10n.t(
                '{0} commit(s) were expected, {1} found (git skips commits already present in the parent). Check the history before pushing.',
                pending.expected,
                own.length,
            ),
        );
    }

    let upstreamRemote: string | undefined;
    try {
        upstreamRemote = (await repo.getBranch(pending.branch)).upstream?.remote;
    } catch {
        upstreamRemote = undefined;
    }
    const pushRemote = upstreamRemote ?? pending.remote;

    const buttons: ModalButton[] = [{ label: vscode.l10n.t('Close'), value: 'close', variant: 'secondary' }];
    if (pushRemote) {
        buttons.push({
            label: vscode.l10n.t('Push (--force-with-lease)'),
            value: 'push',
            variant: 'primary',
        });
    }

    const result = await ConfirmModal.show(context, {
        title: vscode.l10n.t('"{0}" updated', pending.branch),
        message:
            own.length === 1
                ? vscode.l10n.t(
                      'git log {0}..{1} — 1 commit specific to the branch:',
                      pending.parentRef,
                      pending.branch,
                  )
                : vscode.l10n.t(
                      'git log {0}..{1} — {2} commits specific to the branch:',
                      pending.parentRef,
                      pending.branch,
                      own.length,
                  ),
        detail: formatCommitList(own),
        warning: warnings.length > 0 ? warnings.join('\n\n') : undefined,
        buttons,
    });

    if (result?.button !== 'push' || !pushRemote) {
        return;
    }
    try {
        await withGitProgress(() =>
            repo.push(pushRemote, pending.branch, upstreamRemote === undefined, ForcePushMode.ForceWithLease),
        );
        vscode.window.showInformationMessage(
            vscode.l10n.t('"{0}" pushed to {1} (--force-with-lease).', pending.branch, pushRemote),
        );
    } catch (err) {
        vscode.window.showErrorMessage(vscode.l10n.t('Push failed: {0}', errorMessage(err)));
    }
}

/**
 * À appeler après un `git rebase --continue` / `--skip` réussi : si le rebase était une
 * « mise à jour avec un rebase » et qu'il est maintenant terminé, enchaîne la vérification.
 */
export async function resumePendingUpdate(
    gitApi: API,
    repo: Repository,
    context: vscode.ExtensionContext,
): Promise<void> {
    const pending = context.workspaceState.get<PendingUpdate>(PENDING_KEY);
    if (!pending || (await isRebaseInProgress(gitApi.git.path, repo.rootUri.fsPath))) {
        return;
    }
    await context.workspaceState.update(PENDING_KEY, undefined);
    // Un rebase abandonné hors de YorGit laisse l'état en place : on ne finalise que si
    // la branche mise à jour est bien celle sur laquelle le rebase vient de se terminer.
    const head = (await runGit(gitApi.git.path, ['rev-parse', '--abbrev-ref', 'HEAD'], repo.rootUri.fsPath)).trim();
    if (head !== pending.branch) {
        return;
    }
    await finalize(gitApi, repo, context, pending);
}

export async function clearPendingUpdate(context: vscode.ExtensionContext): Promise<void> {
    await context.workspaceState.update(PENDING_KEY, undefined);
}

export function registerUpdateWithRebase(
    gitApi: API,
    provider: BranchesProvider,
    context: vscode.ExtensionContext,
): vscode.Disposable[] {
    const setParent = vscode.commands.registerCommand('haerphi-yorgit.set-branch-parent', async (node?: BranchLeaf) => {
        const repo = getRepo(gitApi);
        if (!repo) {
            return;
        }
        const branch = node?.branch.name ?? repo.state.HEAD?.name;
        if (!branch) {
            return;
        }
        try {
            const current = (await readParents(repo)).get(branch);
            const parent = await pickParent(gitApi, repo, branch, current);
            if (parent) {
                // Une écriture de config ne déclenche pas repo.state.onDidChange.
                provider.refresh();
                vscode.window.showInformationMessage(vscode.l10n.t('Parent of "{0}" set to "{1}".', branch, parent));
            }
        } catch (err) {
            vscode.window.showErrorMessage(vscode.l10n.t('Could not save the parent branch: {0}', errorMessage(err)));
        }
    });

    const update = vscode.commands.registerCommand('haerphi-yorgit.update-with-rebase', async (node?: BranchLeaf) => {
        const repo = getRepo(gitApi);
        if (!repo) {
            return;
        }
        const gitPath = gitApi.git.path;
        const cwd = repo.rootUri.fsPath;
        const currentBranch = repo.state.HEAD?.name;
        const branch = node?.branch.name ?? currentBranch;
        if (!branch) {
            vscode.window.showErrorMessage(vscode.l10n.t('Could not determine the current branch (detached HEAD?)'));
            return;
        }

        try {
            if (await isRebaseInProgress(gitPath, cwd)) {
                vscode.window.showErrorMessage(
                    vscode.l10n.t('A rebase is already in progress. Finish or abort it first.'),
                );
                return;
            }

            let autostash = false;
            if (await hasTrackedChanges(gitPath, cwd)) {
                if (branch !== currentBranch) {
                    vscode.window.showErrorMessage(
                        vscode.l10n.t(
                            'The working tree has uncommitted changes. Commit or stash them before updating "{0}".',
                            branch,
                        ),
                    );
                    return;
                }
                const stashLabel = vscode.l10n.t('Stash Automatically');
                const choice = await vscode.window.showWarningMessage(
                    vscode.l10n.t('The working tree has uncommitted changes.'),
                    {
                        modal: true,
                        detail: vscode.l10n.t(
                            'They can be stashed before the rebase and restored afterwards (git rebase --autostash).',
                        ),
                    },
                    stashLabel,
                );
                if (choice !== stashLabel) {
                    return;
                }
                autostash = true;
            }

            let parentName = (await readParents(repo)).get(branch);
            if (!parentName) {
                parentName = await pickParent(gitApi, repo, branch, undefined);
                if (!parentName) {
                    return;
                }
                provider.refresh();
            }
            if (parentName === branch) {
                vscode.window.showErrorMessage(vscode.l10n.t('A branch cannot be its own parent.'));
                return;
            }

            const remote = await remoteForParent(repo, parentName);
            if (remote) {
                try {
                    await withGitProgress(() => repo.fetch({ remote }));
                } catch (err) {
                    vscode.window.showErrorMessage(vscode.l10n.t('Fetch failed: {0}', errorMessage(err)));
                    return;
                }
            }

            const parent = await resolveParentRef(gitPath, cwd, parentName, remote);
            if (!parent) {
                const changeLabel = vscode.l10n.t('Change Parent…');
                const action = await vscode.window.showErrorMessage(
                    vscode.l10n.t('Parent branch "{0}" was found neither locally nor on the remote.', parentName),
                    changeLabel,
                );
                if (action === changeLabel) {
                    await vscode.commands.executeCommand('haerphi-yorgit.set-branch-parent', node);
                }
                return;
            }

            if (await isAncestor(gitPath, cwd, parent.ref, branch)) {
                vscode.window.showInformationMessage(
                    vscode.l10n.t('"{0}" is already up to date with {1}.', branch, parent.ref),
                );
                return;
            }

            const root = getRootBranches().includes(parent.name);
            const plan: Plan = {
                branch,
                parent,
                root,
                detection: await detectOldBase(gitPath, cwd, branch, parent.ref, root),
            };

            if (!(await confirmPlan(gitApi, repo, context, plan))) {
                return;
            }

            const pending: PendingUpdate = {
                branch,
                parentRef: parent.ref,
                remote: parent.remote,
                expected: plan.detection.commits.length,
                originalBranch: currentBranch,
            };
            await context.workspaceState.update(PENDING_KEY, pending);

            try {
                await runGit(gitPath, rebaseArgs(plan, autostash), cwd, { logStdout: true });
            } catch (err) {
                if (await isRebaseInProgress(gitPath, cwd)) {
                    await reportConflicts(gitApi, repo, context);
                    return;
                }
                await clearPendingUpdate(context);
                await withGitProgress(() => repo.status());
                vscode.window.showErrorMessage(
                    vscode.l10n.t('Rebase failed: {0}', err instanceof GitError ? err.message : errorMessage(err)),
                );
                return;
            }

            await clearPendingUpdate(context);
            await finalize(gitApi, repo, context, pending);
        } catch (err) {
            vscode.window.showErrorMessage(vscode.l10n.t('Update with rebase failed: {0}', errorMessage(err)));
        }
    });

    return [setParent, update];
}
