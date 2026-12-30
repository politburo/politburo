// The trial's passkey run: real Chromium, a virtual authenticator over the
// DevTools protocol, and the trial Worker served locally by `wrangler dev`.
// It contacts no deployed service. Run from trials/passkey:
//
//   node browser/passkey-run.mjs http://localhost:8787
//
// It prints one line per step, carries on past a step that fails, and exits
// non-zero at the end if any did.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// biome-ignore lint/correctness/noUndeclaredDependencies: the browser run uses the machine's own Playwright and Chromium; the trial installs neither.
const { chromium } = require("playwright");
const origin = process.argv[2] ?? "http://localhost:8787";
const owner = { authorization: "Owner trial-owner-token-for-tests-only-00001" };
const library = fileURLToPath(
  new URL("../node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js", import.meta.url),
);

let failed = false;
function step(name, ok, detail = "") {
  console.log(`${ok ? "pass" : "FAIL"}: ${name}${detail === "" ? "" : ` (${detail})`}`);
  if (!ok) failed = true;
}

async function post(path, body, headers = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const person = `grace-${Date.now()}`;
const token = `token-${person}`;
const added = await post("/trial/people", { id: person, token }, owner);
step("the owner adds a person", added.status === 200);

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: {
    protocol: "ctap2",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
  },
});

// In the page: the library's calls and Better Auth's routes, with the page's cookies.
async function inPage(action, argument) {
  return page.evaluate(
    async ({ action, argument }) => {
      const call = async (path, init) => {
        const response = await fetch(`/api/auth${path}`, {
          credentials: "include",
          headers: { "content-type": "application/json" },
          ...init,
        });
        const text = await response.text();
        return { status: response.status, body: text === "" ? null : JSON.parse(text) };
      };
      const { startRegistration, startAuthentication } = globalThis.SimpleWebAuthnBrowser;
      switch (action) {
        case "register": {
          const options = await call("/passkey/generate-register-options", { method: "GET" });
          if (options.status !== 200) return options;
          const response = await startRegistration({ optionsJSON: options.body });
          return call("/passkey/verify-registration", {
            method: "POST",
            body: JSON.stringify({ response, name: "trial key" }),
          });
        }
        case "authenticate": {
          const options = await call("/passkey/generate-authenticate-options", { method: "GET" });
          if (options.status !== 200) return options;
          try {
            const response = await startAuthentication({ optionsJSON: options.body });
            return call("/passkey/verify-authentication", {
              method: "POST",
              body: JSON.stringify({ response }),
            });
          } catch (error) {
            return { status: 0, body: { error: String(error) } };
          }
        }
        case "list":
          return call("/passkey/list-user-passkeys", { method: "GET" });
        case "delete":
          return call("/passkey/delete-passkey", { method: "POST", body: JSON.stringify({ id: argument }) });
        case "session":
          return call("/get-session", { method: "GET" });
        case "signOut":
          return call("/sign-out", { method: "POST", body: "{}" });
        default:
          throw new Error(`no action ${action}`);
      }
    },
    { action, argument },
  );
}

async function open() {
  await page.goto(`${origin}/`);
  await page.addScriptTag({ path: library });
}

// Sign in once by a link, as a person whose browser has no passkey yet.
const link = await post("/trial/link", {}, { authorization: `Person ${token}` });
await page.goto(link.body.url);
await page.addScriptTag({ path: library });
const first = await inPage("session");
step("a link signs the person in", first.body?.user?.name === person);

const registered = await inPage("register");
step("the person adds a passkey", registered.status === 200, `status ${registered.status}`);

const listed = await inPage("list");
const keys = Array.isArray(listed.body) ? listed.body : [];
step("the passkey is listed", keys.length === 1, `${keys.length} listed`);

await inPage("signOut");
const out = await inPage("session");
step("signing out ends the session", out.body === null);

await open();
const signedIn = await inPage("authenticate");
const again = await inPage("session");
step(
  "the passkey signs the person in with no link",
  signedIn.status === 200 && again.body?.user?.name === person,
  `status ${signedIn.status}`,
);

const removed = await inPage("delete", keys[0]?.id);
const after = await inPage("list");
step("the person removes the passkey", removed.status === 200 && after.body?.length === 0);

await inPage("signOut");
await open();
const refused = await inPage("authenticate");
step("a removed passkey signs no one in", refused.status === 401, `status ${refused.status}`);

// The authenticator still holds the removed key, and would offer it first;
// take it off, so the steps below test the second key alone.
const held = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
for (const credential of held.credentials) {
  await cdp.send("WebAuthn.removeCredential", { authenticatorId, credentialId: credential.credentialId });
}

// A second passkey, then the owner renews the person's token: the passkey must sign no one in.
const link2 = await post("/trial/link", {}, { authorization: `Person ${token}` });
await page.goto(link2.body.url);
await page.addScriptTag({ path: library });
const second = await inPage("register");
step("the person adds a second passkey", second.status === 200, `status ${second.status}`);
await inPage("signOut");
await open();
const control = await inPage("authenticate");
step("the second passkey signs the person in", control.status === 200, `status ${control.status}`);

// Renewing the token ends the session and deletes the passkey, as the owners
// ruled: whoever held a leaked token could have added a passkey of their own.
const renewal = await post(`/trial/people/${person}/renew`, { token: `${token}-renewed` }, owner);
const renewedOut = await inPage("session");
step("renewing the token ends the browser's session", renewal.status === 200 && renewedOut.body === null);
await open();
const afterRenewal = await inPage("authenticate");
step(
  "a passkey added before the renewal signs no one in",
  afterRenewal.status === 401,
  `status ${afterRenewal.status}`,
);

// The person opens a new link with the new token and adds their passkey
// again; the authenticator's deleted key is taken off first, as above.
const stale = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
for (const credential of stale.credentials) {
  await cdp.send("WebAuthn.removeCredential", { authenticatorId, credentialId: credential.credentialId });
}
const link3 = await post("/trial/link", {}, { authorization: `Person ${token}-renewed` });
await page.goto(link3.body.url);
await page.addScriptTag({ path: library });
const third = await inPage("register");
step("with the new token the person adds a passkey again", third.status === 200, `status ${third.status}`);
const ownerRemoval = await fetch(`${origin}/trial/people/${person}`, { method: "DELETE", headers: owner });
const ended = await inPage("session");
step("removing the person ends the browser's session", ownerRemoval.status === 200 && ended.body === null);
await open();
const afterRemoval = await inPage("authenticate");
step("a removed person's passkey signs no one in", afterRemoval.status === 401, `status ${afterRemoval.status}`);

const credentials = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
console.log(`authenticator holds ${credentials.credentials.length} credentials`);
await browser.close();
process.exit(failed ? 1 : 0);
