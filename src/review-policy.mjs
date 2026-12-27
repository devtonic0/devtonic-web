import { redactSecretText } from './secret-requests.mjs';

// The same exclusion policy applies before opening a file and before showing a tool chip.
const sensitive = /^(?:\.env.*|env|\.git|\.ssh|\.aws|\.gnupg|\.hermes.*|\.devtonic|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ed25519|ecdsa).*|(?:client[_-]?secret|credentials?|cdp_api_key|service[-_]?account|secrets?|keypair|private[-_]?key)(?:[._-].*)?|.*\.(?:key|p12|pfx|pem|keystore|jks|sqlite3?|db))$/i;
// Do not confuse ordinary authentication source with a credential store.
const sourceFile = /^(?:auth|secrets?)\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|vue|svelte|css)$/i;
export function reviewable(name) {
  return typeof name === 'string' && name.length <= 1024 && !/[\x00-\x1f\x7f\\:\uFFFD]/.test(name) &&
    name.split('/').every((part, index, parts) => {
      if (!part || part === '.' || part === '..') return false;
      const isFile = index === parts.length - 1;
      if (isFile && sourceFile.test(part)) return true;
      return !sensitive.test(part) && !(isFile && /^auth(?:[._-]|$)/i.test(part));
    });
}

export function cleanPatch(text) {
  if (/-----BEGIN [^-\n]*PRIVATE KEY-----/i.test(text)) return '';
  // Preserve indentation, hunk markers and trailing context; redaction trims its input.
  return redactSecretText(`!\n${text}\n!`).slice(2, -2)
    .replace(/^([+\- ]).*DEVTONIC_SECRET_REQUEST:.*$/gmi, '$1[redacted]');
}
