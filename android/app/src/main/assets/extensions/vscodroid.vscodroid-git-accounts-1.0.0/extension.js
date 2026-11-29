const vscode = require('vscode');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * Git accounts for GitHub and GitLab, without a terminal.
 *
 * On a phone, the usual way to make `git push` work (an SSH key pasted into a
 * web page, or a token typed at a password prompt) is the step people stop at.
 * This extension answers git's username and password questions itself, through
 * the git extension's credentials provider API. That API is the path the git
 * extension's askpass already takes, for Source Control and for `git` in the
 * integrated terminal alike (`git.terminalAuthentication`), so nothing is
 * written to `.gitconfig` and no helper program has to be started: on Android a
 * program under the app's files cannot be exec'd directly, and askpass is the
 * route already proven to work.
 *
 * GitHub reuses the editor's own GitHub sign-in (the device-code flow that
 * Copilot Chat signs in with), asking for the `repo` and `workflow` scopes.
 * GitLab has no sign-in provider in the editor, and its OAuth flows need an
 * application registered per instance, so a personal access token is asked for
 * instead. That works the same on gitlab.com and on a self-managed instance.
 * Tokens live in SecretStorage, never in a file this extension writes.
 */

const GITHUB_HOST = 'github.com';
const GITHUB_SCOPES = ['repo', 'workflow', 'read:user', 'user:email'];
const GITLAB_DEFAULT_HOST = 'gitlab.com';
const GITLAB_SCOPES = 'api,read_repository,write_repository';
/** globalState key: the GitLab hosts that have a token, in the order added. */
const GITLAB_HOSTS_KEY = 'gitlabHosts';
/** Any non-empty username works with a GitLab token; this is GitLab's own example. */
const GITLAB_TOKEN_USER = 'oauth2';
/** How long a call to a host's API may take before it counts as failed. */
const API_TIMEOUT_MS = 20000;

/** The device's own shared storage, as Android mounts it for the first user. */
const INTERNAL_STORAGE = '/storage/emulated/0';
/** An SD card or USB drive is mounted at /storage/<volume id>, an id like 1A2B-3C4D. */
const REMOVABLE_VOLUME = /^[0-9A-F]{4}-[0-9A-F]{4}$/i;
const DEFAULT_REPO_FOLDER = 'Projects';
/** globalState key: the repository folder question was asked once at startup. */
const ASKED_REPO_FOLDER_KEY = 'askedRepoFolder';

let context;

function gitlabSecretKey(host) {
    return `gitlab:${host}`;
}

function gitlabHosts() {
    return context.globalState.get(GITLAB_HOSTS_KEY, []);
}

async function setGitlabHosts(hosts) {
    await context.globalState.update(GITLAB_HOSTS_KEY, hosts);
}

/**
 * The host part of what someone typed: `gitlab.example.com`, a full URL, or a
 * URL with a path, all lowercased. Null when nothing host-like is left.
 */
function normaliseHost(input) {
    let text = (input || '').trim();
    if (!text) return null;
    if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
    try {
        const url = new URL(text);
        return url.host.toLowerCase() || null;
    } catch {
        return null;
    }
}

async function fetchJson(url, headers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
        const response = await fetch(url, { headers, signal: controller.signal });
        if (!response.ok) {
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

function gitlabApi(host, token, path) {
    return fetchJson(`https://${host}/api/v4${path}`, { 'PRIVATE-TOKEN': token });
}

async function githubSession(createIfNone) {
    return vscode.authentication.getSession('github', GITHUB_SCOPES, createIfNone
        ? { createIfNone: true }
        : { silent: true });
}

// -- git identity -----------------------------------------------------------

let gitApi;

/** The git extension's API, or undefined when it is missing or disabled. */
async function getGitApi() {
    if (gitApi) return gitApi;
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) return undefined;
    const exports = extension.isActive ? extension.exports : await extension.activate();
    if (!exports || !exports.enabled) return undefined;
    gitApi = exports.getAPI(1);
    return gitApi;
}

/**
 * Runs the git binary the git extension itself runs. A bare `git` is not used:
 * it resolves through PATH to a program the extension host may not be allowed
 * to exec, while this path is the one every Source Control action already uses.
 */
function runGit(api, args) {
    return new Promise((resolve) => {
        execFile(api.git.path, args, { timeout: API_TIMEOUT_MS }, (error, stdout) => {
            resolve(error ? null : stdout.trim());
        });
    });
}

/** The global commit name and email, each null when git has none. */
async function currentIdentity(api) {
    return {
        name: await runGit(api, ['config', '--global', 'user.name']),
        email: await runGit(api, ['config', '--global', 'user.email']),
    };
}

/**
 * Asks for the commit name and email, starting from what git or the account
 * already has. Every commit carries both, and git refuses to commit without
 * them, so this is the one way out that never depends on what a host shares.
 */
async function setIdentity(suggested) {
    const api = await getGitApi();
    if (!api) return;
    const current = await currentIdentity(api);
    const hint = suggested || {};
    const name = await vscode.window.showInputBox({
        title: vscode.l10n.t('Name for your commits'),
        value: current.name || hint.name || '',
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim() ? undefined : vscode.l10n.t('Enter a name')),
    });
    if (name === undefined) return;
    const email = await vscode.window.showInputBox({
        title: vscode.l10n.t('Email for your commits'),
        value: current.email || hint.email || '',
        ignoreFocusOut: true,
        validateInput: (v) => (/^[^\s@]+@[^\s@]+$/.test(v.trim()) ? undefined : vscode.l10n.t('Enter an email address')),
    });
    if (email === undefined) return;
    await runGit(api, ['config', '--global', 'user.name', name.trim()]);
    await runGit(api, ['config', '--global', 'user.email', email.trim()]);
    vscode.window.showInformationMessage(vscode.l10n.t('Commits will now be signed as {0} <{1}>.', name.trim(), email.trim()));
}

/**
 * Offers to set the global commit name and email from the account just signed
 * in, but only when git has none. A commit refused with "Please tell me who you
 * are" is the next wall a phone user hits after the password one, and the
 * account usually knows the answer. When it does not share an email (GitLab
 * often keeps it private), the name and email are asked for instead of the
 * offer quietly not appearing. An identity someone set themselves is never
 * touched.
 */
async function offerIdentity(name, email) {
    const api = await getGitApi();
    if (!api) return;
    const current = await currentIdentity(api);
    if (current.name && current.email) return;
    if (!name || !email) {
        const set = vscode.l10n.t('Set Name and Email');
        const answer = await vscode.window.showWarningMessage(
            vscode.l10n.t('Git needs a name and email before you can commit. They are saved in every commit you push.'),
            set,
        );
        if (answer === set) await setIdentity({ name, email });
        return;
    }
    const use = vscode.l10n.t('Use for commits');
    const other = vscode.l10n.t('Use Something Else');
    const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t('Git has no name and email for your commits yet. Use {0} <{1}>?', name, email),
        use,
        other,
    );
    if (answer === use) {
        await runGit(api, ['config', '--global', 'user.name', name]);
        await runGit(api, ['config', '--global', 'user.email', email]);
    } else if (answer === other) {
        await setIdentity({ name, email });
    }
}

/** GitHub's name and email for commits; the private no-reply address when none is shared. */
async function githubIdentity(session) {
    const headers = { Authorization: `Bearer ${session.accessToken}`, 'User-Agent': 'VSCodroid' };
    const user = await fetchJson('https://api.github.com/user', headers);
    let email = user.email;
    if (!email) {
        try {
            const emails = await fetchJson('https://api.github.com/user/emails', headers);
            const primary = emails.find((e) => e.primary) || emails[0];
            email = primary && primary.email;
        } catch {
            // A session made for another extension may lack the user:email scope.
        }
    }
    if (!email && user.id && user.login) email = `${user.id}+${user.login}@users.noreply.github.com`;
    return { name: user.name || user.login, email };
}

/**
 * GitLab's name and email for commits. A token often sees no email at all,
 * so gitlab.com falls back to the private commit address GitLab itself
 * offers; a self-hosted instance may not accept that one, so it is left out.
 */
function gitlabIdentity(host, user) {
    let email = user.commit_email || user.public_email || user.email;
    if (!email && host === 'gitlab.com' && user.id && user.username) {
        email = `${user.id}-${user.username}@users.noreply.gitlab.com`;
    }
    return { name: user.name || user.username, email };
}

let identityChecked = false;

/**
 * Once per session, when a repository opens and git has no commit identity,
 * offers one from whichever account is signed in, or asks for it. This covers
 * the sign-ins that never ran a command here: the clone prompt, another
 * extension's GitHub login, or an offer dismissed earlier.
 */
async function checkIdentity() {
    if (identityChecked) return;
    const api = await getGitApi();
    if (!api) return;
    const current = await currentIdentity(api);
    if (current.name && current.email) return;
    identityChecked = true;
    let found = {};
    for (const host of gitlabHosts()) {
        const token = await context.secrets.get(gitlabSecretKey(host));
        if (!token) continue;
        try {
            found = gitlabIdentity(host, await gitlabApi(host, token, '/user'));
            if (found.email) break;
        } catch {
            // An expired token just means no suggestion from that host.
        }
    }
    if (!found.email) {
        try {
            const session = await githubSession(false);
            if (session) found = await githubIdentity(session);
        } catch {
            // No silent GitHub session: ask instead.
        }
    }
    await offerIdentity(found.name, found.email);
}

// -- where repositories go ------------------------------------------------

function canWrite(dir) {
    try {
        fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
        fs.readdirSync(dir);
        return true;
    } catch {
        return false;
    }
}

/**
 * Whether the app holds All files access, which this fork asks for so that a
 * repository can live on shared storage as ordinary files. Without it, the
 * device's storage lists folders but hides what other apps saved, and writing
 * there fails.
 */
function hasAllFilesAccess() {
    return canWrite(INTERNAL_STORAGE);
}

function freeSpace(dir) {
    try {
        const stats = fs.statfsSync(dir);
        const gb = (stats.bavail * stats.bsize) / 1e9;
        return vscode.l10n.t('{0} GB free', gb.toFixed(gb < 10 ? 1 : 0));
    } catch {
        return '';
    }
}

/**
 * The storage volumes a repository can go on: the device's own storage, then
 * every SD card or USB drive mounted under /storage. A removable volume the app
 * cannot write to is still listed, marked, so a missing card and a refused one
 * do not look the same.
 */
function storageVolumes() {
    const volumes = [{
        label: vscode.l10n.t('Phone or tablet storage'),
        dir: INTERNAL_STORAGE,
        writable: canWrite(INTERNAL_STORAGE),
    }];
    let names = [];
    try {
        names = fs.readdirSync('/storage');
    } catch {
        // No listing of /storage on this device: only the device's storage is offered.
    }
    for (const name of names.filter((n) => REMOVABLE_VOLUME.test(n)).sort()) {
        const dir = `/storage/${name}`;
        volumes.push({ label: vscode.l10n.t('SD card ({0})', name), dir, writable: canWrite(dir) });
    }
    return volumes;
}

function repoFolder() {
    return vscode.workspace.getConfiguration('git').get('defaultCloneDirectory') || '';
}

async function explainAllFilesAccess() {
    await vscode.window.showWarningMessage(
        vscode.l10n.t('VSCodroid needs All files access to keep repositories on your storage.'),
        {
            modal: true,
            detail: vscode.l10n.t('Turn it on in Android Settings > Apps > VSCodroid > All files access (some devices list it under Special app access), then run this command again.'),
        },
    );
}

/**
 * Lets the user pick the folder every clone goes into: a volume, then a folder
 * on it, created when missing. It becomes `git.defaultCloneDirectory`, which
 * Git: Clone, the GitHub clone list and Clone from GitLab all start in.
 *
 * The folder is deliberately NOT marked safe for git as a whole. Files on
 * shared storage are owned by the media provider, so git calls every
 * repository there "dubious ownership", and that check is the only thing
 * stopping a repository another app planted (with a `.git/config` that names
 * an fsmonitor or hooks program) from running code the moment the editor
 * opens it. Clone from GitLab trusts the one repository it just cloned; any
 * other is left to the git extension's own "unsafe repository" prompt, so the
 * user decides.
 */
async function chooseRepoFolder() {
    if (!hasAllFilesAccess()) {
        await explainAllFilesAccess();
        return undefined;
    }
    const current = repoFolder();
    const volumes = storageVolumes();
    let volume = volumes[0];
    if (volumes.length > 1) {
        const picked = await vscode.window.showQuickPick(
            volumes.map((v) => ({
                label: v.label,
                description: v.writable ? freeSpace(v.dir) : vscode.l10n.t('Android does not let the app write here'),
                detail: v.dir,
                volume: v,
            })),
            { placeHolder: vscode.l10n.t('Where should your repositories be saved?') },
        );
        if (!picked) return undefined;
        volume = picked.volume;
    }
    if (!volume.writable) {
        vscode.window.showErrorMessage(vscode.l10n.t('Android does not let the app write to {0}. Pick another storage.', volume.dir));
        return undefined;
    }
    const suggested = current.startsWith(`${volume.dir}/`) ? current.slice(volume.dir.length + 1) : DEFAULT_REPO_FOLDER;
    const relative = await vscode.window.showInputBox({
        title: vscode.l10n.t('Folder for your repositories'),
        prompt: vscode.l10n.t('A folder on {0}. It is created if it does not exist, and other apps can see the files.', volume.label),
        value: suggested,
        ignoreFocusOut: true,
        validateInput: (text) => {
            const clean = text.trim().replace(/^\/+|\/+$/g, '');
            if (!clean || clean.split('/').includes('..')) return vscode.l10n.t('Type a folder name such as Projects');
            if (/^Android(\/|$)/i.test(clean)) return vscode.l10n.t('Android keeps the Android folder for apps. Choose another name.');
            return null;
        },
    });
    if (relative === undefined) return undefined;
    const dir = path.join(volume.dir, relative.trim().replace(/^\/+|\/+$/g, ''));
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
        vscode.window.showErrorMessage(vscode.l10n.t('Could not create {0}: {1}', dir, String(error.message || error)));
        return undefined;
    }
    await vscode.workspace.getConfiguration('git').update('defaultCloneDirectory', dir, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage(vscode.l10n.t('New clones will be saved in {0}.', dir));
    return dir;
}

/** globalState key: repositories trusted ahead of a clone, still to be checked. */
const PENDING_TRUST_KEY = 'pendingTrust';
/** How long a trusted path may wait for its clone before the trust is withdrawn. */
const PENDING_TRUST_MS = 30 * 60 * 1000;

function clonePath(parent, url) {
    const name = decodeURIComponent(url.replace(/\/+$/, '').split('/').pop() || '').replace(/\.git$/, '');
    if (!parent || !name || name === '.' || name === '..' || name.includes('/')) return null;
    return path.join(parent, name);
}

async function safeDirectories(api) {
    return ((await runGit(api, ['config', '--global', '--get-all', 'safe.directory'])) || '').split('\n');
}

/**
 * Marks the one repository Clone from GitLab is about to create as safe for
 * git, by its exact path, and only when nothing is there yet: a folder that
 * already exists was not made by this clone. It is done before the clone
 * because the git extension may open the new repository in this window, which
 * restarts this extension before anything after the clone could run. The
 * trust is checked by verifyPendingTrust. See chooseRepoFolder for why the
 * folder above it is never trusted as a whole.
 */
async function trustBeforeClone(parent, url) {
    const repo = clonePath(parent, url);
    if (!repo || fs.existsSync(repo)) return;
    const api = await getGitApi();
    if (!api) return;
    if (!(await safeDirectories(api)).includes(repo)) {
        await runGit(api, ['config', '--global', '--add', 'safe.directory', repo]);
    }
    const pending = context.globalState.get(PENDING_TRUST_KEY, []).filter((p) => p.repo !== repo);
    await context.globalState.update(PENDING_TRUST_KEY, [...pending, { repo, url, at: Date.now() }]);
}

/**
 * Keeps a trust given before a clone only for the repository that clone made:
 * its origin must be the address cloned. Reading a repository's config runs
 * none of its programs, so this is safe on one that is not ours. A clone that
 * never arrived loses its trust after a while; any other mismatch loses it now.
 */
async function verifyPendingTrust() {
    const pending = context.globalState.get(PENDING_TRUST_KEY, []);
    if (pending.length === 0) return;
    const api = await getGitApi();
    if (!api) return;
    const keep = [];
    for (const entry of pending) {
        const hasRepo = fs.existsSync(path.join(entry.repo, '.git'));
        if (!hasRepo && Date.now() - entry.at < PENDING_TRUST_MS) {
            keep.push(entry);
            continue;
        }
        const origin = hasRepo
            ? await runGit(api, ['config', '--file', path.join(entry.repo, '.git', 'config'), '--get', 'remote.origin.url'])
            : null;
        if (origin !== entry.url) {
            await runGit(api, ['config', '--global', '--fixed-value', '--unset-all', 'safe.directory', entry.repo]);
        }
    }
    await context.globalState.update(PENDING_TRUST_KEY, keep);
}

/**
 * The folder a clone should go into, asking for one first when none is set
 * and the app can write to shared storage. Undefined leaves the git extension
 * to ask, as it always has.
 */
async function ensureRepoFolder() {
    if (repoFolder() || !hasAllFilesAccess()) return repoFolder() || undefined;
    return chooseRepoFolder();
}

/**
 * Asks once, at the first start with All files access and no clone folder,
 * so a phone user's first clone does not land in the app's private storage
 * where no file manager can reach it.
 */
async function askRepoFolderOnce() {
    if (context.globalState.get(ASKED_REPO_FOLDER_KEY) || repoFolder() || !hasAllFilesAccess()) return;
    await context.globalState.update(ASKED_REPO_FOLDER_KEY, true);
    const choose = vscode.l10n.t('Choose folder');
    const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t('Where should cloned repositories go? Pick a folder on your phone or tablet storage, or on an SD card.'),
        choose,
    );
    if (answer === choose) await chooseRepoFolder();
}

// -- credentials provider ---------------------------------------------------

/**
 * Answers git's username and password questions for the hosts signed in here.
 * Returning undefined lets the next provider, or git's own prompt, answer.
 */
const credentialsProvider = {
    async getCredentials(uri) {
        const host = (uri.authority || '').replace(/^[^@]*@/, '').toLowerCase();
        if (host === GITHUB_HOST) {
            const session = await githubSession(true).catch(() => undefined);
            if (!session) return undefined;
            return { username: session.account.label, password: session.accessToken };
        }
        if (gitlabHosts().includes(host)) {
            const token = await context.secrets.get(gitlabSecretKey(host));
            if (token) return { username: GITLAB_TOKEN_USER, password: token };
        }
        return undefined;
    },
};

// -- commands -------------------------------------------------------------

async function signInGitHub() {
    let session;
    try {
        session = await githubSession(true);
    } catch (error) {
        vscode.window.showErrorMessage(vscode.l10n.t('GitHub sign-in did not finish: {0}', String(error.message || error)));
        return;
    }
    if (!session) return;
    vscode.window.showInformationMessage(
        vscode.l10n.t('Signed in to GitHub as {0}. Push, pull and clone over HTTPS now use this account.', session.account.label),
    );
    try {
        const identity = await githubIdentity(session);
        await offerIdentity(identity.name, identity.email);
    } catch {
        // The identity is an offer, not part of signing in.
    }
    await ensureRepoFolder();
}

async function signInGitLab() {
    const hostInput = await vscode.window.showInputBox({
        title: vscode.l10n.t('Sign in to GitLab'),
        prompt: vscode.l10n.t('GitLab address. Keep gitlab.com, or type your own server.'),
        value: GITLAB_DEFAULT_HOST,
        ignoreFocusOut: true,
        validateInput: (text) => (normaliseHost(text) ? null : vscode.l10n.t('Type an address such as gitlab.com')),
    });
    if (hostInput === undefined) return;
    const host = normaliseHost(hostInput);

    const create = vscode.l10n.t('Create a token');
    const have = vscode.l10n.t('I have a token');
    const choice = await vscode.window.showInformationMessage(
        vscode.l10n.t('GitLab needs a personal access token with the scopes api, read_repository and write_repository.'),
        { modal: true },
        create,
        have,
    );
    if (!choice) return;
    if (choice === create) {
        const page = `https://${host}/-/user_settings/personal_access_tokens?name=VSCodroid&scopes=${GITLAB_SCOPES}`;
        await vscode.env.openExternal(vscode.Uri.parse(page));
    }

    const token = await vscode.window.showInputBox({
        title: vscode.l10n.t('Sign in to GitLab'),
        prompt: vscode.l10n.t('Paste the personal access token for {0}', host),
        password: true,
        ignoreFocusOut: true,
    });
    if (!token || !token.trim()) return;

    let user;
    try {
        user = await gitlabApi(host, token.trim(), '/user');
    } catch (error) {
        const message = error.status === 401
            ? vscode.l10n.t('{0} refused this token. Check that it is not expired and has the api scope.', host)
            : vscode.l10n.t('Could not reach {0}: {1}', host, String(error.message || error));
        vscode.window.showErrorMessage(message);
        return;
    }

    await context.secrets.store(gitlabSecretKey(host), token.trim());
    const hosts = gitlabHosts();
    if (!hosts.includes(host)) await setGitlabHosts([...hosts, host]);
    vscode.window.showInformationMessage(
        vscode.l10n.t('Signed in to {0} as {1}. Push, pull and clone over HTTPS now use this account.', host, user.username),
    );
    const identity = gitlabIdentity(host, user);
    await offerIdentity(identity.name, identity.email);
    await ensureRepoFolder();
}

async function pickGitlabHost() {
    const hosts = gitlabHosts();
    if (hosts.length === 0) {
        const signIn = vscode.l10n.t('Sign in to GitLab');
        const answer = await vscode.window.showInformationMessage(vscode.l10n.t('No GitLab account is signed in yet.'), signIn);
        if (answer === signIn) await signInGitLab();
        return gitlabHosts()[0];
    }
    if (hosts.length === 1) return hosts[0];
    return vscode.window.showQuickPick(hosts, { placeHolder: vscode.l10n.t('Which GitLab?') });
}

async function cloneFromGitLab() {
    const host = await pickGitlabHost();
    if (!host) return;
    const token = await context.secrets.get(gitlabSecretKey(host));
    if (!token) return;

    let projects;
    try {
        projects = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Listing your projects on {0}', host) },
            () => gitlabApi(host, token, '/projects?membership=true&simple=true&order_by=last_activity_at&per_page=100'),
        );
    } catch (error) {
        vscode.window.showErrorMessage(vscode.l10n.t('Could not reach {0}: {1}', host, String(error.message || error)));
        return;
    }
    const picked = await vscode.window.showQuickPick(
        projects.map((p) => ({ label: p.path_with_namespace, description: p.description || '', url: p.http_url_to_repo })),
        { placeHolder: vscode.l10n.t('Project to clone'), matchOnDescription: true },
    );
    if (!picked) return;
    const folder = await ensureRepoFolder();
    await trustBeforeClone(folder, picked.url).catch(() => undefined);
    try {
        await vscode.commands.executeCommand('git.clone', picked.url, folder);
    } finally {
        await verifyPendingTrust().catch(() => undefined);
    }
}

async function signOut() {
    const items = gitlabHosts().map((host) => ({ label: host, host }));
    const github = await githubSession(false).catch(() => undefined);
    if (github) items.unshift({ label: GITHUB_HOST, description: github.account.label, github: true });
    if (items.length === 0) {
        vscode.window.showInformationMessage(vscode.l10n.t('No Git account is signed in.'));
        return;
    }
    const picked = await vscode.window.showQuickPick(items, { placeHolder: vscode.l10n.t('Account to sign out of') });
    if (!picked) return;
    if (picked.github) {
        // The GitHub session belongs to the editor, which Copilot Chat shares;
        // only the editor's Accounts menu can end it.
        vscode.window.showInformationMessage(
            vscode.l10n.t('GitHub is signed in for the whole editor. Sign out from the Accounts menu at the bottom of the Activity Bar.'),
        );
        return;
    }
    await context.secrets.delete(gitlabSecretKey(picked.host));
    await setGitlabHosts(gitlabHosts().filter((h) => h !== picked.host));
    vscode.window.showInformationMessage(vscode.l10n.t('Signed out of {0}.', picked.host));
}

async function activate(extensionContext) {
    context = extensionContext;
    context.subscriptions.push(
        vscode.commands.registerCommand('vscodroid.gitAccounts.signInGitHub', signInGitHub),
        vscode.commands.registerCommand('vscodroid.gitAccounts.signInGitLab', signInGitLab),
        vscode.commands.registerCommand('vscodroid.gitAccounts.cloneFromGitLab', cloneFromGitLab),
        vscode.commands.registerCommand('vscodroid.gitAccounts.signOut', signOut),
        vscode.commands.registerCommand('vscodroid.gitAccounts.chooseRepoFolder', chooseRepoFolder),
        vscode.commands.registerCommand('vscodroid.gitAccounts.setIdentity', () => setIdentity()),
        // Asked by the SAF bridge, which runs in the page and cannot look at the
        // filesystem, before it warns that shared storage hides files.
        vscode.commands.registerCommand('vscodroid.gitAccounts.hasAllFilesAccess', hasAllFilesAccess),
    );
    verifyPendingTrust().catch(() => undefined);
    askRepoFolderOnce().catch(() => undefined);
    const api = await getGitApi().catch(() => undefined);
    if (!api) return;
    context.subscriptions.push(api.registerCredentialsProvider(credentialsProvider));
    context.subscriptions.push(api.onDidOpenRepository(() => checkIdentity().catch(() => undefined)));
    if (api.repositories.length > 0) checkIdentity().catch(() => undefined);
}

function deactivate() {}

module.exports = { activate, deactivate, normaliseHost, credentialsProvider, storageVolumes };
