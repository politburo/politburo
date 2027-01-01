import { Application, Controller } from "./stimulus.js";
import { startAuthentication, startRegistration } from "./webauthn.js";

class PasskeysController extends Controller {
  static targets = ["form", "fallback", "status"];

  connect() {
    if (!window.isSecureContext || !window.PublicKeyCredential || !navigator.credentials?.create) return;
    this.formTarget.hidden = false;
    this.fallbackTarget.hidden = true;
  }

  async add(event) {
    event.preventDefault();
    const form = this.formTarget;
    const button = form.querySelector("button");
    if (button.disabled) return;
    const fields = new FormData(form);
    const name = fields.get("name").trim();
    if (!name) {
      this.statusTarget.dataset.error = "true";
      this.statusTarget.textContent = "Enter a name for this passkey.";
      return;
    }
    const post = (path, body) =>
      fetch(path, {
        method: "POST",
        mode: "same-origin",
        redirect: "error",
        headers: { "content-type": "application/json", "x-passkey-proof": fields.get("csrf") },
        body,
      });
    let failure = "Couldn’t start registration. Refresh the page and try again.";
    button.disabled = true;
    delete this.statusTarget.dataset.error;
    this.statusTarget.textContent = "Follow the instructions on your device.";
    try {
      const options = await post("/passkeys/options");
      if (!options.ok) throw new Error();
      const optionsJSON = await options.json();
      failure = "Your device didn’t finish creating the passkey. Try again.";
      const response = await startRegistration({ optionsJSON });
      failure = "Couldn’t confirm that the passkey was saved. Refresh the list before trying again.";
      const result = await post("/passkeys/register", JSON.stringify({ name, response }));
      if (result.status !== 204) throw new Error();
      location.replace("/passkeys");
    } catch {
      this.statusTarget.dataset.error = "true";
      this.statusTarget.textContent = failure;
      button.disabled = false;
    }
  }
}

class EntryController extends Controller {
  static targets = ["status"];

  connect() {
    if (window.isSecureContext && window.PublicKeyCredential && navigator.credentials?.get) this.element.hidden = false;
  }

  async signIn(event) {
    const button = event.currentTarget;
    if (button.ariaDisabled === "true") return;
    button.ariaDisabled = "true";
    this.statusTarget.textContent = "";
    const request = { mode: "same-origin", redirect: "error", cache: "no-store" };
    try {
      const form = await fetch("/sign-in/passkey/form", request);
      if (!form.ok) throw new Error();
      const { proof } = await form.json();
      const post = (action, body) =>
        fetch(`/sign-in/passkey/${action}`, {
          ...request,
          method: "POST",
          headers: { "content-type": "application/json", "x-passkey-proof": proof },
          body,
        });
      const options = await post("options");
      if (!options.ok) throw new Error();
      const response = await startAuthentication({ optionsJSON: await options.json() });
      const result = await post("complete", JSON.stringify({ response }));
      if (result.status !== 204) throw new Error();
      location.replace("/workspaces");
    } catch {
      this.statusTarget.textContent = "Couldn’t sign in with a passkey. Try again or use a CLI link.";
      button.removeAttribute("aria-disabled");
    }
  }
}
const app = Application.start();
app.register("passkeys", PasskeysController);
app.register("entry", EntryController);
