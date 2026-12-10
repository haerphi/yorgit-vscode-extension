import { Repository } from '@haerphi/vscode-git-api-types';
import * as fs from 'fs';
import * as path from 'path';
import { runGit } from './git-exec';

/** Clé de config git (`git config branch.<branche>.parent`) qui mémorise la branche parente. */
export function parentConfigKey(branch: string): string {
    return `branch.${branch}.parent`;
}

/**
 * Lit toutes les relations parent/enfant enregistrées dans la config du dépôt.
 *
 * On passe par getConfigs() plutôt que getConfig(key) : ce dernier rejette quand la clé
 * est absente, ce qui est le cas normal pour une branche sans parent.
 */
export async function readParents(repo: Repository): Promise<Map<string, string>> {
    const parents = new Map<string, string>();
    const configs = await repo.getConfigs();
    for (const { key, value } of configs) {
        // git normalise section et variable en minuscules, mais conserve la casse du
        // sous-section (le nom de branche) : `branch.Patrimoine.parent`.
        const match = /^branch\.(.+)\.parent$/i.exec(key);
        if (match && value) {
            parents.set(match[1], value);
        }
    }
    return parents;
}

export interface CommitLine {
    sha: string;
    subject: string;
}

export interface ResolvedParent {
    /** Nom de la branche parente tel qu'enregistré (ex: "Patrimoine"). */
    name: string;
    /** Ref à utiliser comme nouvelle base (ex: "origin/Patrimoine", ou "Patrimoine" sans remote). */
    ref: string;
    /** Remote associé au parent, s'il en a un. */
    remote: string | undefined;
    /** Vrai quand la branche locale du parent diverge de sa version distante (push oublié ?). */
    localDiffers: boolean;
}

async function refExists(gitPath: string, cwd: string, ref: string): Promise<boolean> {
    try {
        await runGit(gitPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd, { quiet: true });
        return true;
    } catch {
        return false;
    }
}

async function revParse(gitPath: string, cwd: string, ref: string): Promise<string> {
    return (await runGit(gitPath, ['rev-parse', '--verify', `${ref}^{commit}`], cwd, { quiet: true })).trim();
}

/**
 * Choisit le remote du parent : celui de son upstream s'il en a un, sinon "origin",
 * sinon le premier remote configuré.
 */
export async function remoteForParent(repo: Repository, parent: string): Promise<string | undefined> {
    const remotes = repo.state.remotes.map(r => r.name);
    if (remotes.length === 0) {
        return undefined;
    }
    const configs = await repo.getConfigs();
    const configured = configs.find(c => c.key.toLowerCase() === `branch.${parent}.remote`.toLowerCase())?.value;
    if (configured && remotes.includes(configured)) {
        return configured;
    }
    return remotes.includes('origin') ? 'origin' : remotes[0];
}

/** À appeler après le fetch : détermine la ref qui représente la nouvelle version du parent. */
export async function resolveParentRef(
    gitPath: string,
    cwd: string,
    parent: string,
    remote: string | undefined,
): Promise<ResolvedParent | undefined> {
    const remoteRef = remote ? `${remote}/${parent}` : undefined;
    const hasRemote = remoteRef !== undefined && (await refExists(gitPath, cwd, `refs/remotes/${remoteRef}`));
    const hasLocal = await refExists(gitPath, cwd, `refs/heads/${parent}`);

    if (hasRemote && remoteRef) {
        let localDiffers = false;
        if (hasLocal) {
            const [l, r] = await Promise.all([
                revParse(gitPath, cwd, `refs/heads/${parent}`),
                revParse(gitPath, cwd, `refs/remotes/${remoteRef}`),
            ]);
            localDiffers = l !== r;
        }
        return { name: parent, ref: remoteRef, remote, localDiffers };
    }
    if (hasLocal) {
        return { name: parent, ref: parent, remote: undefined, localDiffers: false };
    }
    return undefined;
}

export type DetectionReason = 'merge-base' | 'rewritten-parent' | 'merge-commit' | 'manual';

export interface BaseDetection {
    mergeBase: string;
    /** Commit à partir duquel (exclu) les commits de la branche sont rejoués. */
    oldBase: string;
    reason: DetectionReason;
    /** Correspondance trouvée via `git patch-id` (message modifié côté parent). */
    matchedByPatchId: boolean;
    /** Commits propres à la branche (oldBase..branche), du plus récent au plus ancien. */
    commits: CommitLine[];
    /** Nombre de commits entre le nouveau parent et la branche (NEW..branche), pour juger d'une détection douteuse. */
    candidateCount: number;
}

const SEP = '\x1f';

interface Candidate {
    sha: string;
    isMerge: boolean;
    key: string;
}

function commitKey(email: string, authorTime: string, subject: string): string {
    return `${email}|${authorTime}|${subject}`;
}

/** Au-delà, le calcul des patch-id (diff complet de chaque commit) devient trop coûteux pour un simple complément. */
const PATCH_ID_LIMIT = 1500;

async function patchIds(gitPath: string, cwd: string, range: string): Promise<Map<string, string>> {
    const log = await runGit(gitPath, ['log', '-p', '--no-merges', '--no-color', '--pretty=medium', range], cwd, {
        quiet: true,
    });
    const byCommit = new Map<string, string>();
    if (!log.trim()) {
        return byCommit;
    }
    const out = await runGit(gitPath, ['patch-id', '--stable'], cwd, { input: log, quiet: true });
    for (const line of out.split('\n')) {
        const [patchId, sha] = line.trim().split(' ');
        if (patchId && sha) {
            byCommit.set(sha, patchId);
        }
    }
    return byCommit;
}

export async function listCommits(gitPath: string, cwd: string, range: string): Promise<CommitLine[]> {
    const out = await runGit(gitPath, ['log', '--topo-order', `--format=%h${SEP}%s`, range], cwd, { quiet: true });
    return out
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => {
            const [sha, subject] = line.split(SEP);
            return { sha, subject: subject ?? '' };
        });
}

/**
 * Retrouve l'ancienne base d'une branche dont le parent a pu être réécrit (rebase + force-push).
 *
 * Un rebase conserve auteur, date d'auteur et message mais change le SHA : les commits de
 * l'ancien parent encore présents dans la branche ont donc la même clé `%ae|%at|%s` que
 * leur version réécrite dans le nouveau parent. En remontant la branche depuis son sommet,
 * le premier commit reconnu (ou le premier merge) marque la fin des commits propres.
 *
 * `rootParent` : le parent n'est jamais réécrit (develop…) et la branche peut contenir des
 * merges de PR qu'il faut conserver — on s'en tient au merge-base, sans s'arrêter aux merges.
 */
export async function detectOldBase(
    gitPath: string,
    cwd: string,
    branch: string,
    newParent: string,
    rootParent: boolean,
): Promise<BaseDetection> {
    const mergeBase = (await runGit(gitPath, ['merge-base', branch, newParent], cwd, { quiet: true })).trim();

    const candidatesOut = await runGit(
        gitPath,
        ['log', '--topo-order', `--format=%H${SEP}%P${SEP}%ae${SEP}%at${SEP}%s`, `${newParent}..${branch}`],
        cwd,
        { quiet: true },
    );
    const candidates: Candidate[] = candidatesOut
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => {
            const [sha, parents, email, time, subject] = line.split(SEP);
            return {
                sha,
                isMerge: (parents ?? '').trim().split(' ').length > 1,
                key: commitKey(email ?? '', time ?? '', subject ?? ''),
            };
        });

    let oldBase = mergeBase;
    let reason: DetectionReason = 'merge-base';
    let matchedByPatchId = false;

    if (!rootParent && candidates.length > 0) {
        const parentLog = await runGit(
            gitPath,
            ['log', '--no-merges', `--format=%ae${SEP}%at${SEP}%s`, `${mergeBase}..${newParent}`],
            cwd,
            { quiet: true },
        );
        const parentLines = parentLog.split('\n').filter(line => line.length > 0);
        const parentKeys = new Set(
            parentLines.map(line => {
                const [email, time, subject] = line.split(SEP);
                return commitKey(email ?? '', time ?? '', subject ?? '');
            }),
        );

        // Complément optionnel : un patch-id identique reconnaît un commit dont le message
        // a été modifié lors du rebase du parent. Un échec ici ne doit pas bloquer la détection.
        let parentPatchIds = new Set<string>();
        let branchPatchIds = new Map<string, string>();
        if (parentLines.length > 0 && parentLines.length + candidates.length <= PATCH_ID_LIMIT) {
            try {
                const [p, b] = await Promise.all([
                    patchIds(gitPath, cwd, `${mergeBase}..${newParent}`),
                    patchIds(gitPath, cwd, `${newParent}..${branch}`),
                ]);
                parentPatchIds = new Set(p.values());
                branchPatchIds = b;
            } catch {
                // Détection par clé seule.
            }
        }

        for (const c of candidates) {
            if (c.isMerge) {
                oldBase = c.sha;
                reason = 'merge-commit';
                break;
            }
            if (parentKeys.has(c.key)) {
                oldBase = c.sha;
                reason = 'rewritten-parent';
                break;
            }
            const pid = branchPatchIds.get(c.sha);
            if (pid && parentPatchIds.has(pid)) {
                oldBase = c.sha;
                reason = 'rewritten-parent';
                matchedByPatchId = true;
                break;
            }
        }
    }

    const commits = await listCommits(gitPath, cwd, `${oldBase}..${branch}`);
    return { mergeBase, oldBase, reason, matchedByPatchId, commits, candidateCount: candidates.length };
}

/**
 * Propose un parent par défaut : la branche distante la plus proche, c'est-à-dire celle dont
 * le merge-base avec la branche laisse le moins de commits propres (`ref..branche`).
 */
export async function suggestParent(gitPath: string, cwd: string, branch: string): Promise<string | undefined> {
    const refsOut = await runGit(gitPath, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'], cwd, {
        quiet: true,
    });
    const refs = refsOut
        .split('\n')
        .map(r => r.trim())
        // "origin" seul est le raccourci de refs/remotes/origin/HEAD.
        .filter(r => r.includes('/') && !r.endsWith('/HEAD'))
        // La version distante de la branche elle-même n'est pas un parent.
        .filter(r => r.slice(r.indexOf('/') + 1) !== branch);

    const scored = await Promise.all(
        refs.map(async ref => {
            try {
                const count = Number(
                    (await runGit(gitPath, ['rev-list', '--count', `${ref}..${branch}`], cwd, { quiet: true })).trim(),
                );
                return { ref, count };
            } catch {
                return { ref, count: Number.POSITIVE_INFINITY };
            }
        }),
    );
    // count === 0 : la branche est entièrement contenue dans la ref (une branche enfant,
    // ou déjà mergée) — ce n'est pas un parent plausible.
    const best = scored.filter(s => s.count > 0 && Number.isFinite(s.count)).sort((a, b) => a.count - b.count)[0];
    return best ? best.ref.slice(best.ref.indexOf('/') + 1) : undefined;
}

/** Vrai si un rebase est en cours (arrêté sur un conflit ou en pause). */
export async function isRebaseInProgress(gitPath: string, cwd: string): Promise<boolean> {
    try {
        const out = await runGit(
            gitPath,
            ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply'],
            cwd,
            {
                quiet: true,
            },
        );
        return out
            .split('\n')
            .map(p => p.trim())
            .filter(p => p.length > 0)
            .some(p => fs.existsSync(path.isAbsolute(p) ? p : path.join(cwd, p)));
    } catch {
        return false;
    }
}

/** Fichiers suivis modifiés (index ou working tree) — les fichiers non suivis ne gênent pas un rebase. */
export async function hasTrackedChanges(gitPath: string, cwd: string): Promise<boolean> {
    const out = await runGit(gitPath, ['status', '--porcelain', '--untracked-files=no'], cwd, { quiet: true });
    return out.trim().length > 0;
}
