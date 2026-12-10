import { API } from '@haerphi/vscode-git-api-types';
import * as vscode from 'vscode';
import { runGit } from '../../git/git-exec';
import { withGitProgress } from '../../git/git-progress';
import { resumePendingUpdate } from '../branch/update-with-rebase';
import { getRepo } from '../utils';

export function registerSkipRebase(gitApi: API, context: vscode.ExtensionContext): vscode.Disposable {
    return vscode.commands.registerCommand('haerphi-yorgit.skip-rebase', async () => {
        const repo = getRepo(gitApi);
        if (!repo) {
            return;
        }

        const skipLabel = vscode.l10n.t('Skip Commit');
        const confirm = await vscode.window.showWarningMessage(
            vscode.l10n.t('Skip the commit being replayed?'),
            {
                modal: true,
                detail: vscode.l10n.t(
                    'Its changes will not be part of the rebased branch. Useful when the commit is already present in the target.',
                ),
            },
            skipLabel,
        );
        if (confirm !== skipLabel) {
            return;
        }

        try {
            await runGit(gitApi.git.path, ['rebase', '--skip'], repo.rootUri.fsPath, {
                env: { GIT_EDITOR: 'true' },
                logStdout: true,
            });
            await withGitProgress(() => repo.status());
            await resumePendingUpdate(gitApi, repo, context);
        } catch (err) {
            await withGitProgress(() => repo.status());
            vscode.window.showErrorMessage(
                vscode.l10n.t('git rebase --skip failed: {0}', err instanceof Error ? err.message : String(err)),
            );
        }
    });
}
