const vscode = require('vscode');
const { execFile } = require('child_process');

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

/**
 * Offers to set the global commit name and email from the account just signed
 * in, but only when git has none. A commit refused with "Please tell me who you
 * are" is the next wall a phone user hits after the password one, and the
 * account already knows the answer. An identity someone set themselves is
 * never touched.
 */
async function offerIdentity(name, email) {
    if (!name || !email) return;
    const api = await getGitApi();
    if (!api) return;
    const currentName = await runGit(api, ['config', '--global', 'user.name']);
    const currentEmail = await runGit(api, ['config', '--global', 'user.email']);
    if (currentName && currentEmail) return;
    const use = vscode.l10n.t('Use for commits');
    const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t('Git has no name and email for your commits yet. Use {0} <{1}>?', name, email),
        use,
    );
    if (answer !== use) return;
    await runGit(api, ['config', '--global', 'user.name', name]);
    await runGit(api, ['config', '--global', 'user.email', email]);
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
        const headers = { Authorization: `Bearer ${session.accessToken}`, 'User-Agent': 'VSCodroid' };
        const user = await fetchJson('https://api.github.com/user', headers);
        let email = user.email;
        if (!email) {
            const emails = await fetchJson('https://api.github.com/user/emails', headers);
            const primary = emails.find((e) => e.primary) || emails[0];
            email = primary && primary.email;
        }
        await offerIdentity(user.name || user.login, email);
    } catch {
        // The identity is an offer, not part of signing in.
    }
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
    await offerIdentity(user.name || user.username, user.commit_email || user.public_email || user.email);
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
    await vscode.commands.executeCommand('git.clone', picked.url);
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
    );
    const api = await getGitApi().catch(() => undefined);
    if (api) context.subscriptions.push(api.registerCredentialsProvider(credentialsProvider));
}

function deactivate() {}

module.exports = { activate, deactivate, normaliseHost, credentialsProvider };
