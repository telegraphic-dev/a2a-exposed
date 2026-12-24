import { safetyEmojiFromHex } from "./safety-emoji.mjs";
// Local-only custody/trust foundation. These APIs do not enroll a Worker or send traffic.
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { CipherSuite, HkdfSha256 } from "@hpke/core";
import { DhkemX25519HkdfSha256 } from "@hpke/dhkem-x25519";
import { Chacha20Poly1305 } from "@hpke/chacha20poly1305";
import { nativeCredentialOperation } from "./native-store.mjs";
import { sealBackup, openBackup, MAX_BACKUP_FILE, BackupError, validateBackupPassphrase } from "./backup.mjs";
import { generateIdentity, rotateEncryptionKey, verifyBundle, canonicalJSON, parseJSON, seal } from "./index.mjs";

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Chacha20Poly1305() });
const b64 = value => Buffer.from(value).toString("base64url");
const hash = (label, value) => createHash("sha256").update(label + "\n" + canonicalJSON(value)).digest("base64url");
const queues = new Map(), queueContexts = new AsyncLocalStorage(), maintenanceOwners = new WeakMap();
function refuseQueueReentry(root, maintenance = false) {
 if ((queueContexts.getStore() || []).some(c => c.active && (maintenance || c.kind === "maintenance" || c.root === root))) fail("state_queue_reentry");
}
async function acquireQueue(root) {
 const previous = queues.get(root) || Promise.resolve(); let release;
 const own = new Promise(resolve => { release = resolve; }), tail = previous.then(() => own); queues.set(root, tail);
 await previous;
 return () => { release(); if (queues.get(root) === tail) queues.delete(root); };
}
async function inQueueContext(context, action) {
 try { return await queueContexts.run([...(queueContexts.getStore() || []), context], action); }
 finally { context.active = false; }
}
const inflight = new Set();
const UUID = /^[a-f0-9-]{36}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
const POLICIES = ["off", "required", "allow-server-readable"];
export class LocalStateError extends Error {
 constructor(code, next = "Run keys status --json and keys stores --json; no remote settings were changed.") { super(next); this.code = code; this.next = next; }
}
const fail = (code, next) => { throw new LocalStateError(code, next); };
const copy = value => JSON.parse(JSON.stringify(value));
function stateError(error) {
 if (error instanceof LocalStateError) return error;
 if (error instanceof BackupError) return new LocalStateError(error.code, "The encrypted backup could not be validated. Check the protected passphrase source and use a trusted matching backup; nothing was installed.");
 if ([5, 6].includes(error?.errcode)) return new LocalStateError("state_busy", "Another local process holds the store. Read keys status --json after it finishes; no automatic retry or replacement was made.");
 if (error?.code === "ERR_SQLITE_ERROR" || error instanceof SyntaxError) return new LocalStateError("state_corrupt", "Local state could not be read safely. Preserve it and use a matching version or trusted backup; do not initialize over it.");
 if (["native_outcome_unknown", "native_process_unreaped", "key_store_unavailable", "key_store_consent"].includes(error?.code)) return new LocalStateError(error.code, "Read keys status --json and reconcile the exact pending key operation before retrying; no native write/deletion outcome is assumed.");
 if (["EACCES", "EPERM", "ELOOP"].includes(error?.code)) return new LocalStateError("key_store_permissions");
 return new LocalStateError("state_unavailable");
}
function pageInputs(limit, cursor) {
 if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(cursor) || cursor < 0) fail("listing_inputs", "Run keys status --json or peer keys inspect --to ALIAS --json, then use --limit 1..100 and the exact returned nonnegative continuation.");
}

// Windows PowerShell cannot load its security module through a PowerShell 7
// parent's module path. Use the matching system modules for ACL operations.
function aclEnvironment() {
 const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "psmodulepath"));
 env.PSModulePath = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules");
 return env;
}
// The first PowerShell start on a busy or freshly booted Windows machine can take longer than five seconds.
// A timeout still refuses the key; it is never read as a safe ACL.
const ACL_TIMEOUT_MS = 30000;
function permissions(file, directory = false) {
 const stat = fs.lstatSync(file);
 if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) fail("key_store_permissions");
 if (process.platform !== "win32") {
  if ((stat.mode & 0o077) || stat.uid !== process.getuid()) fail("key_store_permissions", "Use an owner-only key directory (0700) and files (0600), then run keys status --json.");
 } else {
  // Require a current-user-only ACL. Do not assume chmod protects Windows files.
  const script = "$ErrorActionPreference='Stop';try{$p=[Console]::In.ReadToEnd();$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$a=Get-Acl -LiteralPath $p;if($null -eq $a){exit 1};$bad=@($a.Access | Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value -notin @($me,'S-1-5-18')});if($bad.Count -gt 0){exit 1};exit 0}catch{exit 1}";
  try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input: file, env: aclEnvironment(), stdio: ["pipe", "ignore", "ignore"], timeout: ACL_TIMEOUT_MS }); }
  catch { fail("key_store_permissions", "Use a current-user-only Windows ACL; then run keys stores --json. No fallback was selected."); }
 }
 return stat;
}
function protect(file) {
 if (process.platform !== "win32") fs.chmodSync(file, fs.statSync(file).isDirectory() ? 0o700 : 0o600);
 else {
  const script = "$ErrorActionPreference='Stop';try{$p=[Console]::In.ReadToEnd();$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;$a=Get-Acl -LiteralPath $p;if($null -eq $a){exit 1};$a.SetAccessRuleProtection($true,$false);foreach($r in @($a.Access)){$a.RemoveAccessRuleAll($r)};$a.SetOwner($me);$r=New-Object System.Security.AccessControl.FileSystemAccessRule($me,'FullControl','Allow');$a.AddAccessRule($r);Set-Acl -LiteralPath $p -AclObject $a;exit 0}catch{exit 1}";
  try { execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input: file, env: aclEnvironment(), stdio: ["pipe", "ignore", "ignore"], timeout: ACL_TIMEOUT_MS }); }
  catch { fail("key_store_permissions"); }
 }
 permissions(file, fs.statSync(file).isDirectory());
}
function privateRead(file, max = 16384) {
 const before = permissions(file); const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
 try { const stat = fs.fstatSync(fd); if (!stat.isFile() || stat.size > max || stat.dev !== before.dev || stat.ino !== before.ino || (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid()))) fail("key_file"); return new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd)); }
 finally { fs.closeSync(fd); }
}
function privateWrite(file, value) {
 const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
 try { fs.writeFileSync(fd, value); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
 protect(file);
 // Persist directory entries where the platform supports directory fsync. The recovery intent
 // remains authoritative if the filesystem or native provider has an uncertain outcome.
 return syncDirectory(path.dirname(file));
}
function syncDirectory(directory) {
 if (process.platform === "win32") return false; // No tested portable directory fsync on Windows.
 let fd;
 try { fd = fs.openSync(directory, "r"); fs.fsyncSync(fd); return true; }
 catch (error) { if (["EINVAL", "ENOTSUP", "EBADF"].includes(error.code)) return false; throw error; }
 finally { if (fd !== undefined) fs.closeSync(fd); }

}
async function serialize(identity) {
 return JSON.stringify({ v: 1, signing: b64(await crypto.subtle.exportKey("pkcs8", identity.signingKey)), encryption: b64(await suite.kem.serializePrivateKey(identity.encryptionKey)) });
}
async function deserialize(value, bundle) {
 try {
  const data = parseJSON(value);
  if (Object.keys(data).sort().join() !== ["v", "signing", "encryption"].sort().join() || data.v !== 1) fail("key_unreadable");
  for (const field of ["signing", "encryption"]) if (typeof data[field] !== "string" || !/^[A-Za-z0-9_-]+$/.test(data[field]) || Buffer.from(data[field], "base64url").toString("base64url") !== data[field]) fail("key_unreadable");
  const signing = Buffer.from(data.signing, "base64url"), encryption = Buffer.from(data.encryption, "base64url");
  if (encryption.length !== 32 || signing.length > 256) fail("key_unreadable");
  return { bundle, signingKey: await crypto.subtle.importKey("pkcs8", signing, "Ed25519", true, ["sign"]), encryptionKey: await suite.kem.deserializePrivateKey(encryption) };
 } catch { fail("key_unreadable", "Private key data failed validation. Preserve it and restore a trusted backup; no key replacement or trust change was made."); }
}

async function nativeStore(input, allowOsConsent, onSpawn) {
 return nativeCredentialOperation(input, { allowOsConsent, onSpawn });
}

export async function stores() {
 let native = false; try { await import("@napi-rs/keyring"); native = ["darwin", "linux", "win32"].includes(process.platform); } catch {}
 return { ok: true, stores: [{ id: "file", available: true, private_keys: "protected local files", unattended: true }, { id: "keychain", available: native, backend: process.platform === "linux" ? "secret-service (no kernel fallback)" : process.platform === "darwin" ? "macOS Keychain" : "Windows Credential Manager", readiness: "not probed; owner authorization may be required", unattended: false }], next: "Select --store file or keychain explicitly; keychain never silently falls back." };
}

function localSafetyFingerprint(local, other) {
  const tuples = [local, other].map(x => ({ cardUrl: x.cardUrl, identityKey: x.identityKey, keyId: x.keyId })).sort((a, b) => Buffer.compare(Buffer.from(a.identityKey, "base64url"), Buffer.from(b.identityKey, "base64url")) || a.cardUrl.localeCompare(b.cardUrl));
  const bytes = createHash("sha256").update("a2a-exposed sealed safety v1\n" + canonicalJSON(tuples)).digest("hex");
  return bytes;
}
export function localSafetyEmoji(local, other) { return safetyEmojiFromHex(localSafetyFingerprint(local, other)); }
export function localSafetyCode(local, other) {
  const bytes = localSafetyFingerprint(local, other);
  const digits = (BigInt("0x" + bytes) % (10n ** 60n)).toString().padStart(60, "0");
  return digits.match(/.{5}/g).join(" ");
}

const SCHEMA_VERSION = 6; // Unreleased checkpoint change; older local drafts are preserved, never migrated.
const recoveryApproval = (configId, row, action) => hash("a2a-exposed local recovery approval v1", { configId, operationId: row.id, operationDigest: row.digest, state: row.state, revision: row.revision, action });
const hostUUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const HOST_FIELDS = ["config_id", "intent_id", "set_id", "epoch", "target_revision", "membership_mac"];
const READINESS_FIELDS = ["alias", "endpoint", "pairing_identity", "trust_record_digest", "trust_record_version", "local_id", "local_bundle_digest", "peer_bundle_digest", "policy", "verification"];
function readinessMembers(input) {
 try {
  const members = parseJSON(canonicalJSON(input));
  if (!Array.isArray(members) || !members.length || members.length > 1000) fail("host_readiness_invalid");
  for (const m of members) {
   if (!exact(m, READINESS_FIELDS) || typeof m.alias !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(m.alias) || !hostUUID.test(m.local_id) || !Number.isSafeInteger(m.trust_record_version) || m.trust_record_version < 1 || m.policy !== "required" || m.verification !== "independent") fail("host_readiness_invalid");
   for (const k of ["pairing_identity", "trust_record_digest", "local_bundle_digest", "peer_bundle_digest"]) if (typeof m[k] !== "string" || !KEY.test(m[k]) || Buffer.from(m[k], "base64url").toString("base64url") !== m[k]) fail("host_readiness_invalid");
   const u = new URL(m.endpoint); if (u.href !== m.endpoint || u.protocol !== "https:" || u.username || u.password || u.search || u.hash) fail("host_readiness_invalid");
  }
  for (const k of ["alias", "pairing_identity"]) if (new Set(members.map(m => m[k])).size !== members.length) fail("host_readiness_invalid");
  return members;
 } catch { fail("host_readiness_invalid"); }
}
const sqlUUID = c => `length(CAST(${c} AS BLOB))=36 AND length(${c})=36 AND substr(${c},9,1)='-' AND substr(${c},14,1)='-' AND substr(${c},19,1)='-' AND substr(${c},24,1)='-' AND substr(${c},15,1)='4' AND substr(${c},20,1) IN ('8','9','a','b') AND length(replace(${c},'-',''))=32 AND replace(${c},'-','') NOT GLOB '*[^0-9a-f]*'`;
function hostGrantBinding(value) {
 try {
  const r = parseJSON(canonicalJSON(value));
  if (!r || Array.isArray(r) || Object.keys(r).sort().join() !== [...HOST_FIELDS].sort().join()) fail("host_grant_invalid");
  for (const key of ["config_id", "intent_id", "set_id", "epoch"]) if (typeof r[key] !== "string" || !hostUUID.test(r[key])) fail("host_grant_invalid");
  if (!Number.isSafeInteger(r.target_revision) || r.target_revision < 1 || typeof r.membership_mac !== "string" || !KEY.test(r.membership_mac) || Buffer.from(r.membership_mac,"base64url").toString("base64url") !== r.membership_mac) fail("host_grant_invalid");
  return r;
 } catch { fail("host_grant_invalid"); }
}
const SCHEMA = `CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS key_operations(id TEXT PRIMARY KEY,kind TEXT NOT NULL,public_json TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,created_ms INTEGER NOT NULL,owner_pid INTEGER NOT NULL,broker_pid INTEGER,revision INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS identities(id TEXT PRIMARY KEY,bundle TEXT NOT NULL,store TEXT NOT NULL,credential_namespace TEXT NOT NULL,live_state TEXT NOT NULL,created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS trust(peer TEXT PRIMARY KEY,version INTEGER NOT NULL,record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trust_history(peer TEXT NOT NULL,version INTEGER NOT NULL,record TEXT NOT NULL,digest TEXT NOT NULL,approved_ms INTEGER NOT NULL,PRIMARY KEY(peer,version));
CREATE TABLE IF NOT EXISTS proposals(digest TEXT PRIMARY KEY,peer TEXT NOT NULL,expected_digest TEXT NOT NULL,expected_version INTEGER NOT NULL,proposal TEXT NOT NULL,state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS replay(local_id TEXT NOT NULL,sender TEXT NOT NULL,message_id TEXT NOT NULL,digest TEXT NOT NULL,context TEXT NOT NULL,task_id TEXT,created_ms INTEGER NOT NULL,PRIMARY KEY(local_id,sender,message_id));
CREATE TABLE IF NOT EXISTS deliveries(id TEXT PRIMARY KEY,local_id TEXT NOT NULL,sender TEXT NOT NULL,message_id TEXT NOT NULL,envelope TEXT NOT NULL,state TEXT NOT NULL,created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS assignments(local_identity TEXT NOT NULL,peer_identity TEXT NOT NULL,request_message_id TEXT NOT NULL,direction TEXT NOT NULL,ack_id TEXT NOT NULL,peer TEXT NOT NULL,context TEXT NOT NULL,request_digest TEXT NOT NULL,task_id TEXT NOT NULL,receipt TEXT NOT NULL,protocol TEXT NOT NULL,trust_digest TEXT NOT NULL,local_key_id TEXT NOT NULL,ack_state TEXT NOT NULL,PRIMARY KEY(local_identity,peer_identity,request_message_id,direction),UNIQUE(local_identity,peer_identity,task_id,direction));
CREATE TABLE IF NOT EXISTS delivery_provenance(id TEXT PRIMARY KEY,peer TEXT NOT NULL,trust_digest TEXT NOT NULL,trust_version INTEGER NOT NULL,local_key_id TEXT NOT NULL,envelope_digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbound(local_identity TEXT NOT NULL,peer_identity TEXT NOT NULL,message_id TEXT NOT NULL,peer TEXT NOT NULL,context TEXT NOT NULL,task_id TEXT,digest TEXT NOT NULL,envelope TEXT NOT NULL,trust_digest TEXT NOT NULL,local_key_id TEXT NOT NULL,reference_digest TEXT,state TEXT NOT NULL,transport_task_id TEXT,protocol TEXT NOT NULL,created_ms INTEGER NOT NULL,PRIMARY KEY(local_identity,peer_identity,message_id));
CREATE TABLE IF NOT EXISTS chains(local_identity TEXT NOT NULL,peer_identity TEXT NOT NULL,context TEXT NOT NULL,task_id TEXT NOT NULL,author_identity TEXT NOT NULL,revision INTEGER NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,terminal INTEGER NOT NULL,PRIMARY KEY(local_identity,peer_identity,context,task_id,author_identity));
CREATE TABLE IF NOT EXISTS host_grant_sets(config_id TEXT NOT NULL CHECK(${sqlUUID("config_id")}),intent_id TEXT PRIMARY KEY NOT NULL CHECK(${sqlUUID("intent_id")}),set_id TEXT NOT NULL UNIQUE CHECK(${sqlUUID("set_id")}),epoch TEXT NOT NULL CHECK(${sqlUUID("epoch")}),target_revision INTEGER NOT NULL CHECK(typeof(target_revision)='integer' AND target_revision>=1 AND target_revision<=9007199254740991),membership_mac TEXT NOT NULL CHECK(length(CAST(membership_mac AS BLOB))=43 AND length(membership_mac)=43 AND membership_mac NOT GLOB '*[^A-Za-z0-9_-]*' AND substr(membership_mac,43,1) IN ('A','E','I','M','Q','U','Y','c','g','k','o','s','w','0','4','8')),state TEXT NOT NULL CHECK(state IN ('staged','ready','void')),UNIQUE(config_id,epoch,target_revision));
CREATE TRIGGER IF NOT EXISTS host_grant_noreplace BEFORE INSERT ON host_grant_sets WHEN EXISTS(SELECT 1 FROM host_grant_sets WHERE intent_id=NEW.intent_id OR set_id=NEW.set_id OR (config_id=NEW.config_id AND epoch=NEW.epoch AND target_revision=NEW.target_revision)) BEGIN SELECT RAISE(ABORT,'host_grant_conflict'); END;
CREATE TRIGGER IF NOT EXISTS host_grant_initial BEFORE INSERT ON host_grant_sets WHEN NEW.state<>'staged' BEGIN SELECT RAISE(ABORT,'host_grant_initial'); END;
CREATE TRIGGER IF NOT EXISTS host_grant_config BEFORE INSERT ON host_grant_sets WHEN NEW.config_id IS NOT (SELECT value FROM meta WHERE key='config_id') BEGIN SELECT RAISE(ABORT,'host_grant_config'); END;
CREATE TRIGGER IF NOT EXISTS host_grant_immutable BEFORE UPDATE OF config_id,intent_id,set_id,epoch,target_revision,membership_mac ON host_grant_sets BEGIN SELECT RAISE(ABORT,'host_grant_immutable'); END;
CREATE TRIGGER IF NOT EXISTS host_grant_retained BEFORE DELETE ON host_grant_sets BEGIN SELECT RAISE(ABORT,'host_grant_retained'); END;
CREATE TRIGGER IF NOT EXISTS host_grant_transition BEFORE UPDATE OF state ON host_grant_sets WHEN NOT ((OLD.state='staged' AND NEW.state IN ('ready','void')) OR (OLD.state='ready' AND NEW.state='void')) BEGIN SELECT RAISE(ABORT,'host_grant_transition'); END;
`;
const SNAPSHOT_TABLES = ["meta", "key_operations", "identities", "trust", "trust_history", "proposals", "replay", "deliveries", "assignments", "delivery_provenance", "outbound", "chains", "host_grant_sets"];
const exact = (value, fields) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === [...fields].sort().join();
async function checkPrivate(value, bundle) {
 const identity = await deserialize(value, bundle);
 await seal({ identity, recipient: bundle, binding: { contextId: randomUUID(), messageId: randomUUID(), taskId: null, role: "user", state: null, kind: "message" }, content: { purpose: "backup-key-check" } });
}
async function validateSnapshot(snapshot, { checkCredentials = true } = {}) {
 const invalid = () => fail("backup_snapshot_invalid", "The backup failed local schema/key validation. Nothing was installed; preserve the original file and use a trusted matching backup.");
 if (!exact(snapshot, ["format", "v", "schema", "configIdentity", "createdMs", "rows", "credentials"]) || snapshot.format !== "a2a-exposed custody snapshot" || snapshot.v !== 1 || snapshot.schema !== SCHEMA_VERSION || !UUID.test(snapshot.configIdentity || "") || !Number.isSafeInteger(snapshot.createdMs) || snapshot.createdMs < 0 || !exact(snapshot.rows, SNAPSHOT_TABLES) || !Array.isArray(snapshot.credentials) || snapshot.credentials.length > 5000) invalid();
 if (!Array.isArray(snapshot.rows.host_grant_sets)) invalid();
 if (snapshot.rows.host_grant_sets.length) fail("backup_host_grants_unsupported", "Host grant archival is not supported in this draft. Preserve the original store; no output/destination was created and no credential provider was accessed.");
 const db = new DatabaseSync(":memory:");
 try {
  db.exec(SCHEMA);
  let total = 0;
  for (const table of SNAPSHOT_TABLES) {
   const rows = snapshot.rows[table], columns = db.prepare(`PRAGMA table_info(${table})`).all();
   if (!Array.isArray(rows) || rows.length > 5000 || (total += rows.length) > 20000) invalid();
   const insert = db.prepare(`INSERT INTO ${table} VALUES(${columns.map(() => "?").join(",")})`);
   for (const row of rows) {
    if (!exact(row, columns.map(x => x.name))) invalid();
    for (const column of columns) {
     const value = row[column.name];
     if (value === null) { if (column.notnull || column.pk) invalid(); }
     else if (column.type === "INTEGER" ? !Number.isSafeInteger(value) : typeof value !== "string" || Buffer.byteLength(value) > 1024 * 1024) invalid();
    }
    insert.run(...columns.map(column => row[column.name]));
   }
  }
  const rows = snapshot.rows;
  const config = rows.meta.find(row => row.key === "config_id");
  if (config?.value !== snapshot.configIdentity || rows.meta.some(row => !["config_id", "restore_source_config", "restore_paused", "restore_created_ms", "restore_source_operations"].includes(row.key))) invalid();
  const bundles = new Map(), operations = new Map();
  for (const row of rows.key_operations) {
   const op = parseJSON(row.public_json);
   const opFields = ["v", "kind", "id", "identityId", "bundle", "store", "namespace", "account", "fileRef", "created_ms", ...(["rotate", "rotate-signer"].includes(op.kind) ? ["previousId", "previousBundleDigest"] : [])];
   if (!exact(op, opFields) || op.v !== 1 || !["initialize", "rotate", "rotate-signer"].includes(op.kind) || op.id !== row.id || row.kind !== op.kind || !UUID.test(op.id) || !UUID.test(op.identityId) || !UUID.test(op.namespace) || !["file", "keychain"].includes(op.store) || op.account !== op.identityId + "/" + op.bundle?.keyId || op.fileRef !== op.identityId + ".key" || !Number.isSafeInteger(op.created_ms) || op.created_ms < 0 || !Number.isSafeInteger(row.revision) || row.revision < 0 || !["committed", "orphan-retained", "observed-absent"].includes(row.state) || hash("a2a-exposed local key operation v1", op) !== row.digest || operations.has(op.identityId)) invalid();
   await verifyBundle(op.bundle, { cardUrl: op.bundle.cardUrl, identityKey: op.bundle.identityKey });
   bundles.set(op.identityId, op.bundle); operations.set(op.identityId, row);
  }
  for (const opRow of operations.values()) {
   const op = parseJSON(opRow.public_json);
   if (op.kind === "rotate") {
    const prior = bundles.get(op.previousId);
    if (!prior || prior.identityKey !== op.bundle.identityKey || prior.cardUrl !== op.bundle.cardUrl || prior.keyId === op.bundle.keyId || hash("a2a-exposed sealed bundle v1", prior) !== op.previousBundleDigest) invalid();
   }
   // A signer rotation replaces the signing identity for the same card URL.
   if (op.kind === "rotate-signer") {
    const prior = bundles.get(op.previousId);
    if (!prior || prior.identityKey === op.bundle.identityKey || prior.cardUrl !== op.bundle.cardUrl || prior.keyId === op.bundle.keyId || hash("a2a-exposed sealed bundle v1", prior) !== op.previousBundleDigest) invalid();
   }
  }
  for (const [id, row] of operations) if (row.state === "committed" && !rows.identities.some(identity => identity.id === id)) invalid();
  for (const row of rows.identities) {
   const bundle = parseJSON(row.bundle), opRow = operations.get(row.id), op = opRow && parseJSON(opRow.public_json);
   if (!op || opRow.state !== "committed" || canonicalJSON(bundle) !== canonicalJSON(op.bundle) || row.store !== op.store || row.credential_namespace !== op.namespace || !["local-only", "retired", "archive-only"].includes(row.live_state)) invalid();
  }
  const seen = new Set();
  for (const credential of checkCredentials ? snapshot.credentials : []) {
   if (!exact(credential, ["id", "value"]) || !bundles.has(credential.id) || seen.has(credential.id)) invalid();
   seen.add(credential.id);
   if (credential.value === null) { if (operations.get(credential.id).state !== "observed-absent") invalid(); }
   else { if (typeof credential.value !== "string" || Buffer.byteLength(credential.value) > 16384) invalid(); await checkPrivate(credential.value, bundles.get(credential.id)); }
  }
  if (checkCredentials && seen.size !== operations.size) invalid();
  for (const row of [...rows.trust, ...rows.trust_history]) {
   const record = parseJSON(row.record);
   if (record.peer !== row.peer || record.version !== row.version || !bundles.has(record.localId) || !POLICIES.includes(record.policy)) invalid();
   await verifyBundle(record.bundle, { cardUrl: record.bundle.cardUrl, identityKey: record.bundle.identityKey });
   if (row.digest && hash("a2a-exposed sealed trust record v1", record) !== row.digest) invalid();
  }
  for (const row of rows.proposals) if (hash("a2a-exposed sealed trust proposal v1", parseJSON(row.proposal)) !== row.digest) invalid();
 } catch (error) { if (error instanceof LocalStateError) throw error; invalid(); }
 finally { db.close(); }
}

// Restores only into a newly reserved private directory. No OS credential writes.
export async function restoreBackup({ source, destination, passphrase, store, acknowledgeReplayRollback = false }) {
 let stage, targetCreated = false, installed = false;
 try {
  if (acknowledgeReplayRollback !== true) fail("restore_ack_required", "Restore can roll back replay history. Explicitly acknowledge this and use a new directory; restored keys remain archive-only.");
  if (store !== "file") fail("restore_store", "This checkpoint supports explicit restore store file only. No native credential write or fallback is performed.");
  if (typeof source !== "string" || !path.isAbsolute(source) || typeof destination !== "string" || !path.isAbsolute(destination)) fail("restore_paths", "Supply protected source-file and new absolute destination-directory paths.");
  if (fs.existsSync(destination)) fail("restore_destination_exists", "Choose a new nonexistent directory; restore never merges or overwrites existing state.");
  const snapshot = openBackup(privateRead(source, MAX_BACKUP_FILE), passphrase);
  await validateSnapshot(snapshot); // Validate every key/row before creating target state.
  fs.mkdirSync(destination, { mode: 0o700 }); targetCreated = true; protect(destination);
  stage = fs.mkdtempSync(path.join(destination, ".restore-")); protect(stage);
  const state = new LocalState(stage, { create: true });
  try {
   // Persist the archive-only hold before any private file is created. A crash
   // rolling back row import must never leave a usable fresh staging store.
   state.db.prepare("INSERT INTO meta VALUES('restore_paused','1')").run();
   state.db.exec("BEGIN IMMEDIATE");
   const newConfig = randomUUID(), rows = snapshot.rows;
   // Operational approvals/pins from a rolled-back copy cannot become live state.
   const meta = [{ key: "config_id", value: newConfig }, { key: "restore_source_config", value: snapshot.configIdentity }, { key: "restore_paused", value: "1" }, { key: "restore_created_ms", value: String(Date.now()) }, { key: "restore_source_operations", value: hash("a2a-exposed restored source operations v1", rows.key_operations) }];
   state.db.exec("DELETE FROM meta");
   for (const table of SNAPSHOT_TABLES) {
    let records = table === "meta" ? meta : rows[table];
    if (table === "identities") records = records.map(row => ({ ...row, store: "file", live_state: "archive-only" }));
    if (table === "key_operations") records = records.map(row => {
     const op = { ...parseJSON(row.public_json), store: "file" };
     return { ...row, public_json: canonicalJSON(op), digest: hash("a2a-exposed local key operation v1", op), revision: row.revision + 1, owner_pid: 0, broker_pid: null };
    });
    const columns = state.db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name);
    const insert = state.db.prepare(`INSERT INTO ${table} VALUES(${columns.map(() => "?").join(",")})`);
    for (const row of records) insert.run(...columns.map(column => row[column]));
   }
   for (const credential of snapshot.credentials) if (credential.value !== null) privateWrite(path.join(state.root, credential.id + ".key"), credential.value + "\n");
   state.db.exec("COMMIT"); validateSchema(state.db);
  } catch (error) { try { state.db.exec("ROLLBACK"); } catch {} throw error; }
  finally { state.close(); }
  // Windows refuses to flush a read-only handle; r+ opens for writing without truncating.
  const sqliteFd = fs.openSync(path.join(stage, "encryption/state.sqlite"), "r+");
  try { fs.fsyncSync(sqliteFd); } finally { fs.closeSync(sqliteFd); }
  let directorySynced = syncDirectory(path.join(stage, "encryption"));
  // Parent was exclusively reserved above. The canonical encryption path appears
  // only after all rows/credentials have been validated and written successfully.
  fs.renameSync(path.join(stage, "encryption"), path.join(destination, "encryption")); installed = true;
  directorySynced = syncDirectory(destination) && directorySynced;
  fs.rmdirSync(stage); stage = null;
  directorySynced = syncDirectory(destination) && directorySynced;
  directorySynced = syncDirectory(path.dirname(destination)) && directorySynced;
  const readback = new LocalState(destination);
  try { return { ok: true, durability: directorySynced ? "file-and-directory-sync-completed" : "directory-sync-unverified", config_identity: readback.configId(), source_config_identity: snapshot.configIdentity, archive_only: true, replay_rollback_acknowledged: true, identities: snapshot.rows.identities.length, next: "Restored keys and pins are archive-only. Live delivery stays paused; a new receiving identity and independent peer verification are required before later enrollment." }; }
  finally { readback.close(); }
 } catch (error) {
  if (targetCreated) fail(installed ? "restore_installed_readback_failed" : "restore_staging_incomplete", "The new private destination is retained for inspection. Nothing was merged into another configuration; do not overwrite or retry over it.");
  throw stateError(error);
 }
}

function validateSchema(db) {
 const expected = new DatabaseSync(":memory:");
 try {
  expected.exec(SCHEMA);
  const query = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name";
  if (JSON.stringify(db.prepare(query).all()) !== JSON.stringify(expected.prepare(query).all())) fail("state_corrupt");
  if (db.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok") fail("state_corrupt");
 } finally { expected.close(); }
}
export class LocalState {
 constructor(configDir, { create = false, write = create, keyring = nativeStore } = {}) {
  this.db = null; this.writable = write; this.keyring = keyring;
  try {
   this.root = path.join(path.resolve(configDir), "encryption");
   if (create && !write) fail("state_readonly");
   if (!fs.existsSync(this.root)) {
    if (!create) return;
    fs.mkdirSync(path.resolve(configDir), { recursive: true, mode: 0o700 });
    try { fs.mkdirSync(this.root, { mode: 0o700 }); protect(this.root); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
   }
   permissions(this.root, true); this.root = fs.realpathSync(this.root); const file = path.join(this.root, "state.sqlite");
   if (!fs.existsSync(file) && !create) return;
   if (fs.existsSync(file)) permissions(file);
   this.db = new DatabaseSync(file, { readOnly: !write }); if (write) protect(file);
   this.db.exec("PRAGMA busy_timeout=5000;");
   if (create) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
     const version = this.db.prepare("PRAGMA user_version").get().user_version;
     const objects = this.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get().n;
     if (version === 0 && objects === 0) {
      this.db.exec(SCHEMA);
      this.db.prepare("INSERT INTO meta VALUES('config_id',?)").run(randomUUID());
      this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
     } else if (version !== SCHEMA_VERSION) fail("state_version_unsupported", "Use the matching local-state version or restore a trusted backup to a new directory; existing state was not replaced.");
     this.db.exec("COMMIT");
    } catch (error) { try { this.db.exec("ROLLBACK"); } catch {} throw error; }
   }
   if (this.db.prepare("PRAGMA user_version").get().user_version !== SCHEMA_VERSION) fail("state_version_unsupported", "Use the matching CLI/local-state version; no automatic migration or replacement was performed.");
   validateSchema(this.db);
   if (!UUID.test(this.db.prepare("SELECT value FROM meta WHERE key='config_id'").get()?.value || "")) fail("state_corrupt");
   if (write) this.db.exec("PRAGMA foreign_keys=ON;");
  } catch (error) { try { this.db?.close(); } catch {} this.db = null; throw stateError(error); }
 }

 close() { if (maintenanceOwners.has(this)) fail("maintenance_queue_active"); this.db?.close(); this.db = null; }
 ready() { if (!this.db) fail("keys_unconfigured", "Run keys stores --json, then keys init with an explicit --store and --card-url in this config directory."); }
 configId() { this.ready(); return this.db.prepare("SELECT value FROM meta WHERE key='config_id'").get().value; }
 async locked(action, { authorizationGuard, withAuthorizationLease } = {}) {
  refuseQueueReentry(this.root);
  const guarded = authorizationGuard !== undefined || withAuthorizationLease !== undefined;
  if (guarded && (typeof authorizationGuard !== "function" || typeof withAuthorizationLease !== "function")) fail("authorization_guard_invalid");
  let runs = 0, leaseActive = true, committed = false, finalResult, pending;
  const run = async () => {
   this.ready(); if (!this.writable) fail("state_readonly");
   if (this.db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1") fail("restore_archive_only", "Restored state cannot authorize live keys or trust. Keep it for archives; create a separate fresh receiving identity and re-verify peers.");
   const root = this.root, db = this.db;
   const check = () => {
    this.ready(); if (this.root !== root || this.db !== db || !this.writable) fail("state_changed");
    if (db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1") fail("restore_archive_only");
    if (!guarded) return;
    if (!leaseActive || runs !== 1) fail("authorization_guard_invalid");
    const approved = authorizationGuard();
    if (approved !== true) { if (approved instanceof Promise) approved.catch(() => {}); fail("authorization_changed", "The current local authorization changed; no new delivery was committed."); }
   };
   const release = await acquireQueue(root), context = { root, kind: "transaction", active: true };
   try {
    return await inQueueContext(context, async () => {
     try { db.exec("BEGIN IMMEDIATE"); check(); const result = await action(); check(); db.exec("COMMIT"); committed = true; finalResult = result; return result; }
     catch (error) { try { db.exec("ROLLBACK"); } catch {} if (error instanceof LocalStateError) throw error; if ([5, 6].includes(error?.errcode)) throw stateError(error); fail("state_unavailable"); }
    });
   } finally { release(); }
  };
  // Host lock must precede the local DB queue and stay held until run has committed/rolled back.
  const invoke = () => { if (++runs !== 1) fail("authorization_guard_invalid"); pending = run(); return pending; };
  if (!guarded) return invoke();
  try { await withAuthorizationLease(invoke); }
  catch (error) { leaseActive = false; if (pending) await pending.catch(() => {}); throw error; }
  leaseActive = false; if (pending) await pending;
  if (runs !== 1 || !committed) fail("authorization_guard_invalid");
  return finalResult;
 }
 // Internal coordinator mechanism, not an approval/admission API. Host authority must precede this queue.
 async _withMaintenanceQueue({ assertAuthority, withAuthorityLease } = {}, action) {
  try {
   refuseQueueReentry(this.root, true);
   if (typeof assertAuthority !== "function" || typeof withAuthorityLease !== "function" || typeof action !== "function") fail("maintenance_queue_invalid");
   this.ready(); if (!this.writable) fail("state_readonly");
   const root = this.root, db = this.db, config = this.configId();
   let runs = 0, authorityActive = true, pending, completed = false, finalResult;
   const run = () => {
    if (++runs !== 1 || !authorityActive) fail("maintenance_queue_invalid");
    pending = (async () => {
     const release = await acquireQueue(root), context = { root, kind: "maintenance", active: true }; let live = true, transaction = false;
     const state = () => {
      if (!live) fail("maintenance_queue_expired");
      if (this.root !== root || this.db !== db || this.writable !== true || db.prepare("SELECT value FROM meta WHERE key='config_id'").get()?.value !== config) fail("maintenance_state_changed");
      if (db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1") fail("restore_archive_only");
     };
     const check = (stage = "transaction") => {
      state(); if (!authorityActive || runs !== 1) fail("maintenance_queue_invalid");
      const approved = assertAuthority(stage);
      if (approved !== true) { if (approved instanceof Promise) approved.catch(() => {}); fail("maintenance_authorization_changed"); }
      state();
     };
     const view = Object.freeze({
      begin: () => { check(); if (transaction) fail("maintenance_transaction_state"); try { db.exec("BEGIN IMMEDIATE"); transaction = true; check(); } catch (error) { try { db.exec("ROLLBACK"); } catch {} transaction = false; throw error; } },
      commit: () => { check(); if (!transaction) fail("maintenance_transaction_state"); db.exec("COMMIT"); transaction = false; check(); },
      rollback: () => { state(); if (!transaction) fail("maintenance_transaction_state"); db.exec("ROLLBACK"); transaction = false; },
      transactionState: () => { state(); return transaction ? "open" : "idle"; },
      configurationIdentity: () => { check(); return config; },
      // Private read-only prerequisite, never human provenance or admission.
      // The caller retains BEGIN IMMEDIATE throughout every await. Native
      // credentials remain gated: no OS prompt is initiated by maintenance.
      assertReadiness: async input => {
       if (!live) fail("maintenance_queue_expired"); const members = readinessMembers(input);
       const started = Date.now();
       const inspect = () => {
        check(); if (!transaction || !db.isTransaction) fail("maintenance_transaction_state");
        if (Date.now() < started) fail("host_readiness_clock");
        if (db.prepare("SELECT 1 FROM key_operations WHERE state!='committed' LIMIT 1").get()) fail("host_readiness_pending");
        return members.map(m => {
         if (db.prepare("SELECT 1 FROM proposals WHERE peer=? AND state='pending' LIMIT 1").get(m.alias)) fail("host_readiness_pending");
         const row = db.prepare("SELECT * FROM trust WHERE peer=?").get(m.alias);
         if (!row || row.version !== m.trust_record_version) fail("host_readiness_changed");
         const r = parseJSON(row.record);
         if (!exact(r, ["v", "configIdentity", "localId", "localKeyId", "localBundleDigest", "peer", "peerEndpoint", "pairingIdentity", "bundle", "policy", "verification", "state", "version"]) || r.v !== 1 || r.configIdentity !== config || r.peer !== m.alias || r.version !== row.version || hash("a2a-exposed sealed trust record v1", r) !== m.trust_record_digest || r.localId !== m.local_id || r.peerEndpoint !== m.endpoint || r.pairingIdentity !== m.pairing_identity || r.localBundleDigest !== m.local_bundle_digest || r.policy !== "required" || r.verification !== "independent" || r.state !== "independently-verified" || hash("a2a-exposed sealed bundle v1", r.bundle) !== m.peer_bundle_digest) fail("host_readiness_changed");
         const key = db.prepare("SELECT * FROM identities WHERE id=?").get(m.local_id);
         if (!key || key.live_state !== "local-only") fail("host_readiness_key");
         const bundle = parseJSON(key.bundle);
         if (hash("a2a-exposed sealed bundle v1", bundle) !== m.local_bundle_digest || bundle.keyId !== r.localKeyId || bundle.identityKey === r.bundle.identityKey || new URL(r.bundle.cardUrl).origin !== new URL(m.endpoint).origin) fail("host_readiness_changed");
         if (key.store !== "file") fail("host_readiness_native_gated");
         return { key: { ...key }, bundle, peerBundle: r.bundle };
        });
       };
       const baseline = inspect(), privateValues = [];
       for (const entry of baseline) {
        await verifyBundle(entry.bundle, { cardUrl: entry.bundle.cardUrl, identityKey: entry.bundle.identityKey });
        await verifyBundle(entry.peerBundle, { cardUrl: entry.peerBundle.cardUrl, identityKey: entry.peerBundle.identityKey });
        const privateValue = await this.privateGet(entry.key, false);
        await checkPrivate(privateValue, entry.bundle); privateValues.push(privateValue);
        // Re-read the complete aggregate, not just the peer whose I/O finished.
        if (canonicalJSON(inspect()) !== canonicalJSON(baseline)) fail("host_readiness_changed");
       }
       for (let n = 0; n < baseline.length; n++) if (privateRead(path.join(root, baseline[n].key.id + ".key")) !== privateValues[n]) fail("host_readiness_key");
       inspect(); return true;
      },
      // Exact approved-proposal/current-record lineage and local comparison.
      // This verifies data consistency only; the host separately verifies its
      // privileged human decision signature. No booleans mint approval here.
      compareApproved: (input, proposalDigests) => {
       const members = readinessMembers(input); let digests;
       try { digests = parseJSON(canonicalJSON(proposalDigests)); } catch { fail("host_comparison_invalid"); }
       if (!Array.isArray(digests) || digests.length !== members.length || new Set(digests).size !== digests.length || digests.some(d => typeof d !== "string" || !KEY.test(d) || Buffer.from(d,"base64url").toString("base64url") !== d)) fail("host_comparison_invalid");
       check(); if (!transaction || !db.isTransaction) fail("maintenance_transaction_state");
       return members.map((m, n) => {
        const row = db.prepare("SELECT * FROM proposals WHERE digest=? AND peer=? AND state='approved'").get(digests[n], m.alias), trust = db.prepare("SELECT * FROM trust WHERE peer=?").get(m.alias), key = db.prepare("SELECT * FROM identities WHERE id=?").get(m.local_id);
        if (!row || !trust || !key) fail("host_comparison_changed");
        const p = parseJSON(row.proposal), r = parseJSON(trust.record), local = parseJSON(key.bundle);
        if (!exact(p,["v","configIdentity","localIdentity","localKeyId","localBundleDigest","localId","peer","peerEndpoint","pairingIdentity","currentRecordDigest","currentRecordVersion","newBundleDigest","newBundle","newPolicy","operation","verificationDecision","proposalNonce"]) || p.v !== 1 || hash("a2a-exposed sealed trust proposal v1",p) !== digests[n] || row.expected_digest !== p.currentRecordDigest || row.expected_version !== p.currentRecordVersion || p.currentRecordVersion + 1 !== m.trust_record_version || trust.version !== m.trust_record_version || r.version !== m.trust_record_version || hash("a2a-exposed sealed trust record v1",r) !== m.trust_record_digest || p.configIdentity !== config || p.localId !== m.local_id || p.localIdentity !== local.identityKey || p.localKeyId !== local.keyId || p.localBundleDigest !== m.local_bundle_digest || p.peer !== m.alias || p.peerEndpoint !== m.endpoint || p.pairingIdentity !== m.pairing_identity || p.newBundleDigest !== m.peer_bundle_digest || hash("a2a-exposed sealed bundle v1",p.newBundle) !== m.peer_bundle_digest || canonicalJSON(p.newBundle) !== canonicalJSON(r.bundle) || p.newPolicy !== "required" || p.verificationDecision !== "independent" || !["enroll","rotate","re-pair","policy","verify"].includes(p.operation)) fail("host_comparison_changed");
        return { approved_proposal_digest: digests[n], compared_safety_code: localSafetyCode(local, r.bundle), current_trust_digest: m.trust_record_digest, current_trust_version: m.trust_record_version };
       });
      },
      stageGrant: input => {
       if (!live) fail("maintenance_queue_expired"); const r = hostGrantBinding(input); check(); if (!transaction) fail("maintenance_transaction_state"); if (r.config_id !== config) fail("host_grant_config");
       const existing = db.prepare("SELECT * FROM host_grant_sets WHERE intent_id=?").get(r.intent_id);
       if (existing) { if (existing.state !== "staged" || HOST_FIELDS.some(k => existing[k] !== r[k])) fail("host_grant_conflict"); return { ...existing }; }
       if (db.prepare("SELECT 1 FROM host_grant_sets WHERE set_id=? OR (config_id=? AND epoch=? AND target_revision=?)").get(r.set_id,r.config_id,r.epoch,r.target_revision)) fail("host_grant_conflict");
       db.prepare("INSERT INTO host_grant_sets VALUES(?,?,?,?,?,?,'staged')").run(...HOST_FIELDS.map(k => r[k])); return { ...r, state: "staged" };
      },
      inspectGrant: intentId => {
       if (!live) fail("maintenance_queue_expired"); if (typeof intentId !== "string" || !hostUUID.test(intentId)) fail("host_grant_invalid"); check(); if (!transaction) fail("maintenance_transaction_state");
       const r = db.prepare("SELECT * FROM host_grant_sets WHERE intent_id=?").get(intentId); if (!r) return null;
       const { state: phase, ...binding } = { ...r }; hostGrantBinding(binding); if (binding.config_id !== config || !["staged","ready","void"].includes(phase)) fail("host_grant_invalid"); return { ...r };
      },
      transitionGrant: (input, expected, next) => {
       if (!live) fail("maintenance_queue_expired"); const r = hostGrantBinding(input); check(); if (!transaction) fail("maintenance_transaction_state"); if (r.config_id !== config) fail("host_grant_config");
       if (!(expected === "staged" && ["ready","void"].includes(next) || expected === "ready" && next === "void")) fail("host_grant_transition");
       const changed = db.prepare("UPDATE host_grant_sets SET state=? WHERE config_id=? AND intent_id=? AND set_id=? AND epoch=? AND target_revision=? AND membership_mac=? AND state=?").run(next,...HOST_FIELDS.map(k => r[k]),expected).changes;
       if (changed !== 1) fail("host_grant_stale"); return { ...r, state: next };
      }
     });
     try {
      return await inQueueContext(context, async () => {
       check("entry"); maintenanceOwners.set(this, context);
       const result = await action(view);
       if (transaction) fail("maintenance_transaction_open");
       check("exit");
       completed = true; finalResult = result; return result;
      });
     } finally {
      live = false; try { db.exec("ROLLBACK"); } catch {} maintenanceOwners.delete(this); release();
     }
    })();
    return pending;
   };
   try { await withAuthorityLease(run); }
   catch (error) { authorityActive = false; if (pending) await pending.catch(() => {}); throw error; }
   authorityActive = false; if (pending) await pending;
   if (runs !== 1 || !completed) fail("maintenance_queue_invalid");
   return finalResult;
  } catch (error) { throw stateError(error); }
 }
 status({ limit = 20, identityCursor = 0, operationCursor = 0 } = {}) {
  pageInputs(limit, identityCursor); pageInputs(limit, operationCursor);
  if (!this.db) return { ok: true, configured: false, identities: [], operations: [], next: "Run keys stores --json before keys init." };
  const rows = this.db.prepare("SELECT rowid AS cursor,id,bundle,store,live_state,created_ms FROM identities WHERE rowid>? ORDER BY rowid LIMIT ?").all(identityCursor, limit + 1);
  const identities = rows.slice(0, limit).map(row => {
   // Metadata-only file check: never read private bytes or prompt the OS keychain.
   let private_key_status = "not_checked", next = "OS keychain availability is not checked by status; use explicit --allow-os-consent on the intended send/read.";
   if (row.store === "file") {
    try { permissions(path.join(this.root, row.id + ".key")); private_key_status = "present"; next = "File exists with protected permissions; this listing does not verify its key material."; }
    catch (error) {
     private_key_status = error.code === "ENOENT" ? "key_missing" : "unavailable";
     next = private_key_status === "key_missing" ? "Restore the original private key from its protected backup; do not run keys init or replace the key. No plaintext fallback." : "Check the original key file permissions and store; do not initialize replacement keys.";
    }
   }
   return { id: row.id, bundle: JSON.parse(row.bundle), key_store: row.store, live_state: row.live_state, private_key_status, next, created_ms: row.created_ms };
  });
  const opRows = this.db.prepare("SELECT rowid AS cursor,id,public_json,digest,state,created_ms,broker_pid,revision FROM key_operations WHERE rowid>? ORDER BY rowid LIMIT ?").all(operationCursor, limit + 1);
  const operations = opRows.slice(0, limit).map(row => ({ id: row.id, operation: JSON.parse(row.public_json), digest: row.digest, state: row.state, created_ms: row.created_ms, broker_pid: row.broker_pid, revision: row.revision, recovery_choices: row.state === "committed" ? [] : ["adopt", "abandon-if-absent"].map(action => ({ action, approval_digest: recoveryApproval(this.configId(), row, action) })) }));
  return { ok: true, configured: Boolean(this.db.prepare("SELECT id FROM identities LIMIT 1").get()), config_identity: this.configId(), archive_only: this.db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1", identities, operations, next_identity_cursor: rows.length > limit ? rows[limit - 1].cursor : null, next_operation_cursor: opRows.length > limit ? opRows[limit - 1].cursor : null, next: "Continue listings with the returned cursors. For pending key creation, reconcile the exact operation/digest; do not repeat initialization." };
 }

 row(id) { this.ready(); const row = this.db.prepare("SELECT * FROM identities WHERE id=?").get(id); if (!row) fail("key_unknown", "Select an exact identity ID from keys status --json."); return row; }
 async privateGet(row, allowOsConsent) {
  const bundle = JSON.parse(row.bundle), account = row.id + "/" + bundle.keyId;
  if (row.store === "keychain" && allowOsConsent !== true) fail("key_store_consent");
  try {
   const value = row.store === "file" ? privateRead(path.join(this.root, row.id + ".key")) : await this.keyring({ op: "get", namespace: row.credential_namespace, account }, allowOsConsent);
   if (typeof value !== "string") fail("key_lost", "The private key is unavailable. Restore a trusted protected backup or plan an explicit key replacement; do not change peer trust automatically.");
   return value;
  } catch (error) {
   if (error instanceof LocalStateError) throw error;
   if (error.code === "ENOENT") fail("key_lost", "The private key file is missing. Restore a trusted protected backup; old encrypted history may be unreadable.");
   fail("key_store_unavailable");
  }
 }
 rotationPlan(id) {
  const row = this.row(id);
  if (this.db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1") fail("restore_archive_only");
  if (row.live_state !== "local-only") fail("key_retired", "Select the current local identity from keys status --json; retired keys remain for archives only.");
  if (this.db.prepare("SELECT id FROM key_operations WHERE state IN ('prepared','writing','secret-written','uncertain') LIMIT 1").get()) fail("initialization_pending", "Reconcile the exact pending key operation from keys status --json before planning another key change.");
  const latest = this.db.prepare("SELECT id,digest,state,revision FROM key_operations ORDER BY rowid DESC LIMIT 1").get();
  const plan = { configIdentity: this.configId(), action: "rotate-receiving-key", previousId: id, previousBundleDigest: hash("a2a-exposed sealed bundle v1", parseJSON(row.bundle)), keyStore: row.store, latestOperation: latest ? { ...latest } : null };
  return { ok: true, plan, approval_digest: hash("a2a-exposed local rotation approval v1", plan), next: "Ask the human to approve this exact local key-rotation plan. Old decryption keys are retained; peer trust is not automatically changed." };
 }
 async rotateLocal({ id: previousId, approvalDigest, ownerApproved = false, allowOsConsent = false, now = Date.now() }) {
  if (ownerApproved !== true) fail("owner_approval_required", "List the exact local rotation plan and obtain human approval; no key change was made.");
  if (!Number.isSafeInteger(now) || now < 0) fail("clock_invalid");
  const plan = this.rotationPlan(previousId);
  if (plan.approval_digest !== approvalDigest) fail("approval_stale");
  const previous = this.row(previousId);
  if (previous.store === "keychain" && allowOsConsent !== true) fail("key_store_consent");
  const identity = await rotateEncryptionKey(await this.loadIdentity(previousId, { allowOsConsent }), now);
  const value = await serialize(identity), id = randomUUID(), namespace = randomUUID(), opId = randomUUID();
  const operation = { v: 1, kind: "rotate", id: opId, identityId: id, bundle: identity.bundle, store: previous.store, namespace, account: id + "/" + identity.bundle.keyId, fileRef: id + ".key", created_ms: now, previousId, previousBundleDigest: plan.plan.previousBundleDigest };
  const digest = hash("a2a-exposed local key operation v1", operation);
  await this.locked(async () => {
   if (this.rotationPlan(previousId).approval_digest !== approvalDigest) fail("approval_stale");
   this.db.prepare("INSERT INTO key_operations(id,kind,public_json,digest,state,created_ms,owner_pid) VALUES(?,?,?,?,?,?,?)").run(opId, "rotate", canonicalJSON(operation), digest, "prepared", now, process.pid);
  });
  inflight.add(opId);
  try {
   this.db.prepare("UPDATE key_operations SET state='writing',revision=revision+1 WHERE id=?").run(opId);
   if (previous.store === "file") privateWrite(path.join(this.root, operation.fileRef), value + "\n");
   else await this.keyring({ op: "set", namespace, account: operation.account, value }, allowOsConsent, pid => this.db.prepare("UPDATE key_operations SET broker_pid=?,revision=revision+1 WHERE id=?").run(pid, opId));
   this.db.prepare("UPDATE key_operations SET state='secret-written',revision=revision+1 WHERE id=?").run(opId);
   return await this.locked(async () => {
    const current = this.row(previousId);
    if (current.live_state !== "local-only" || hash("a2a-exposed sealed bundle v1", parseJSON(current.bundle)) !== operation.previousBundleDigest) fail("approval_stale");
    this.db.prepare("UPDATE identities SET live_state='retired' WHERE id=?").run(previousId);
    this.db.prepare("INSERT INTO identities VALUES(?,?,?,?,?,?)").run(id, canonicalJSON(identity.bundle), previous.store, namespace, "local-only", now);
    this.db.prepare("UPDATE key_operations SET state='committed',revision=revision+1 WHERE id=?").run(opId);
    return { ok: true, id, previous_id: previousId, bundle: identity.bundle, key_store: previous.store, old_key_retained: true, next: "The new receiving key is local only. Existing peer pins are held until a new exact proposal is approved; old keys remain available for archive opening." };
   });
  } catch {
   try { this.db.prepare("UPDATE key_operations SET state='uncertain',revision=revision+1 WHERE id=? AND state<>'committed'").run(opId); } catch {}
   const error = new LocalStateError("rotation_uncertain", "The new private key may have been written. Inspect keys status --json and reconcile its exact intent; do not repeat rotation or delete old keys.");
   error.details = { operation_id: opId, operation_digest: digest }; throw error;
  } finally { inflight.delete(opId); }
 }

 // Signer-authority rotation (#379), local only. A fresh signing and receiving identity is
 // created for the same card URL; the old identity is retired: it still opens old history
 // and never signs again. Pins bound to it are held until a new human-approved pairing.
 // Recorded as a "rotate-signer" key operation with its lineage; the store schema stays v6.
 // A key rotation intent that is not yet resolved for this local identity.
 pendingRotation(localId) {
  return !!this.db.prepare("SELECT id FROM key_operations WHERE kind IN ('rotate','rotate-signer') AND state IN ('prepared','writing','secret-written','uncertain') AND json_extract(public_json,'$.previousId')=? LIMIT 1").get(localId);
 }
 heldPinsFor(id) {
  return this.db.prepare("SELECT peer,version,record FROM trust ORDER BY peer").all()
   .map(pin => ({ peer: pin.peer, version: pin.version, record: parseJSON(pin.record) }))
   .filter(pin => pin.record.localId === id && pin.record.state !== "revoked")
   .map(pin => ({ peer: pin.peer, version: pin.version, state: pin.record.state }));
 }
 signerRotationPlan(id) {
  const row = this.row(id);
  if (this.db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1") fail("restore_archive_only");
  if (row.live_state !== "local-only") fail("key_retired", "Select the current local identity from keys status --json; retired keys remain for archives only.");
  if (this.db.prepare("SELECT id FROM key_operations WHERE state IN ('prepared','writing','secret-written','uncertain') LIMIT 1").get()) fail("initialization_pending", "Reconcile the exact pending key operation from keys status --json before planning another key change.");
  const bundle = parseJSON(row.bundle);
  const latest = this.db.prepare("SELECT id,digest,state,revision FROM key_operations ORDER BY rowid DESC LIMIT 1").get();
  const pins = this.heldPinsFor(id);
  const plan = { configIdentity: this.configId(), action: "rotate-signing-identity", previousId: id, previousBundleDigest: hash("a2a-exposed sealed bundle v1", bundle), previousIdentityKey: bundle.identityKey, cardUrl: bundle.cardUrl, keyStore: row.store, heldPins: pins, latestOperation: latest ? { ...latest } : null };
  return { ok: true, plan, approval_digest: hash("a2a-exposed local signer rotation approval v1", plan), next: "Ask the human to approve this exact plan. A new signing and receiving identity is created; the old one is retired, still opens old history and never signs again. Listed pins are held until a new human-approved pairing and keys verify. The inbox's published key and its peer records do not change." };
 }
 // Read-only: peers whose current, non-revoked pin still uses a key retired by keys rotate.
 rotatedPins() {
  const retired = new Set(this.db.prepare("SELECT id FROM identities WHERE live_state='retired'").all().map(row => row.id));
  if (!retired.size) return [];
  return this.db.prepare("SELECT peer,record FROM trust ORDER BY peer").all()
   .map(row => ({ peer: row.peer, record: parseJSON(row.record) }))
   .filter(pin => pin.record.state !== "revoked" && retired.has(pin.record.localId))
   .map(pin => ({ peer: pin.peer, local_id: pin.record.localId }));
 }
 async rotateSigner({ id: previousId, approvalDigest, ownerApproved = false, allowOsConsent = false, now = Date.now() }) {
  if (ownerApproved !== true) fail("owner_approval_required", "List the exact signer rotation plan and obtain human approval; no key change was made.");
  if (!Number.isSafeInteger(now) || now < 0) fail("clock_invalid");
  const plan = this.signerRotationPlan(previousId);
  if (plan.approval_digest !== approvalDigest) fail("approval_stale", "The plan changed. Run keys rotate --id ID --json again and approve the new digest; no key change was made.");
  const previous = this.row(previousId);
  if (previous.store === "keychain" && allowOsConsent !== true) fail("key_store_consent");
  const identity = await generateIdentity(plan.plan.cardUrl, now);
  const value = await serialize(identity), id = randomUUID(), namespace = randomUUID(), opId = randomUUID();
  // The intent carries its lineage so an interrupted rotation can be completed by exact recovery.
  const operation = { v: 1, kind: "rotate-signer", id: opId, identityId: id, bundle: identity.bundle, store: previous.store, namespace, account: id + "/" + identity.bundle.keyId, fileRef: id + ".key", created_ms: now, previousId, previousBundleDigest: plan.plan.previousBundleDigest };
  const digest = hash("a2a-exposed local key operation v1", operation);
  await this.locked(async () => {
   if (this.signerRotationPlan(previousId).approval_digest !== approvalDigest) fail("approval_stale");
   this.db.prepare("INSERT INTO key_operations(id,kind,public_json,digest,state,created_ms,owner_pid) VALUES(?,?,?,?,?,?,?)").run(opId, "rotate-signer", JSON.stringify(operation), digest, "prepared", now, process.pid);
  });
  inflight.add(opId);
  try {
   this.db.prepare("UPDATE key_operations SET state='writing',revision=revision+1 WHERE id=?").run(opId);
   if (previous.store === "file") privateWrite(path.join(this.root, operation.fileRef), value + "\n");
   else await this.keyring({ op: "set", namespace, account: operation.account, value }, allowOsConsent, pid => this.db.prepare("UPDATE key_operations SET broker_pid=?,revision=revision+1 WHERE id=?").run(pid, opId));
   this.db.prepare("UPDATE key_operations SET state='secret-written',revision=revision+1 WHERE id=?").run(opId);
   return await this.locked(async () => {
    const current = this.row(previousId);
    if (current.live_state !== "local-only" || hash("a2a-exposed sealed bundle v1", parseJSON(current.bundle)) !== plan.plan.previousBundleDigest) fail("approval_stale");
    // The approved plan named the pins it holds; trust changes are blocked while the intent is pending.
    if (canonicalJSON(this.heldPinsFor(previousId)) !== canonicalJSON(plan.plan.heldPins)) fail("approval_stale");
    this.db.prepare("UPDATE identities SET live_state='retired' WHERE id=?").run(previousId);
    this.db.prepare("INSERT INTO identities VALUES(?,?,?,?,?,?)").run(id, JSON.stringify(identity.bundle), previous.store, namespace, "local-only", now);
    this.db.prepare("UPDATE key_operations SET state='committed',revision=revision+1 WHERE id=?").run(opId);
    return { ok: true, id, previous_id: previousId, bundle: identity.bundle, key_store: previous.store, old_key_retained: true, held_pins: plan.plan.heldPins.map(pin => pin.peer), operation_id: opId, next: "The new identity is local only. The old identity is retired: it opens old history and never signs again. Each held pin needs a new human-approved pairing with the new key, then keys verify." };
   });
  } catch {
   try { this.db.prepare("UPDATE key_operations SET state='uncertain',revision=revision+1 WHERE id=? AND state<>'committed'").run(opId); } catch {}
   const failure = new LocalStateError("rotation_uncertain", "The new private key may have been written. Inspect keys status --json and reconcile its exact intent; do not repeat rotation or delete old keys. The old identity is unchanged unless keys status shows it retired.");
   failure.details = { operation_id: opId, operation_digest: digest }; throw failure;
  } finally { inflight.delete(opId); }
 }

 async createBackup({ destination, passphrase, allowOsConsent = false }) {
  this.ready();
  if (typeof destination !== "string" || !path.isAbsolute(destination)) fail("backup_destination", "Choose a new absolute backup file path; existing files are never overwritten.");
  validateBackupPassphrase(passphrase);
  try { fs.lstatSync(destination); fail("backup_destination_exists", "Choose a new backup file path; existing files and symlinks are never overwritten."); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  let source;
  try {
   // A separate read transaction provides one consistent public-state snapshot even
   // while another process proposes trust changes. Key references are immutable.
   source = new DatabaseSync(path.join(this.root, "state.sqlite"), { readOnly: true });
   source.exec("PRAGMA busy_timeout=5000; BEGIN"); validateSchema(source);
   const rows = {};
   for (const table of SNAPSHOT_TABLES) {
    rows[table] = source.prepare(`SELECT * FROM ${table} LIMIT 5001`).all().map(row => ({ ...row }));
    if (rows[table].length > 5000) fail("backup_too_large");
   }
   if (rows.key_operations.some(row => !["committed", "orphan-retained", "observed-absent"].includes(row.state))) fail("backup_recovery_required", "Run keys status --json and reconcile pending key creation before backing up. No incomplete backup was written.");
   const snapshot = { format: "a2a-exposed custody snapshot", v: 1, schema: SCHEMA_VERSION, configIdentity: rows.meta.find(row => row.key === "config_id")?.value, createdMs: Date.now(), rows, credentials: [] };
   await validateSnapshot(snapshot, { checkCredentials: false }); // Refuse corrupt paths/references before credential access.
   const credentials = snapshot.credentials;
   for (const row of rows.key_operations) {
    const operation = JSON.parse(row.public_json);
    // Committed operations already confirmed broker exit; its historical PID may
    // now name an unrelated process. Retained unresolved outcomes stay fenced.
    if (row.state !== "committed" && row.broker_pid) {
     try { process.kill(row.broker_pid, 0); fail("operation_in_progress"); }
     catch (error) { if (error instanceof LocalStateError || error.code !== "ESRCH") throw new LocalStateError("operation_in_progress"); }
    }
    let value;
    if (operation.store === "keychain") {
     if (allowOsConsent !== true) fail("key_store_consent");
     value = await this.keyring({ op: "get", namespace: operation.namespace, account: operation.account }, allowOsConsent);
    } else {
     try { value = privateRead(path.join(this.root, operation.fileRef)); }
     catch (error) { if (error.code !== "ENOENT") throw error; value = null; }
    }
    if (value == null && row.state !== "observed-absent") fail("key_lost");
    credentials.push({ id: operation.identityId, value: value ?? null });
   }
   await validateSnapshot(snapshot);
   const encrypted = sealBackup(snapshot, passphrase);
   source.exec("COMMIT"); source.close(); source = null;
   let directorySynced;
   try { directorySynced = privateWrite(destination, encrypted); }
   catch (error) { if (error.code === "EEXIST") fail("backup_destination_exists", "The backup destination now exists. Choose a new file path; no existing file was overwritten."); throw error; }
   return { ok: true, durability: directorySynced ? "file-and-directory-sync-completed" : "directory-sync-unverified", config_identity: snapshot.configIdentity, identities: rows.identities.length, archived_credentials: credentials.filter(row => row.value !== null).length, observed_absent_credentials: credentials.filter(row => row.value === null).length, next: "Keep this encrypted file and its passphrase separately. Restore only into a new private directory; restored keys are archive-only." };
  } finally { try { source?.exec("ROLLBACK"); source?.close(); } catch {} }
 }

 async initialize({ store, cardUrl, allowOsConsent = false, now = Date.now() }) {
  if (!["file", "keychain"].includes(store)) fail("key_store", "Select --store from keys stores --json; no store is chosen automatically.");
  if (store === "keychain" && allowOsConsent !== true) fail("key_store_consent", "Pass --allow-os-consent when a human can answer an OS prompt, or use --store file for unattended operation. Run keys stores --json.");
  const identity = await generateIdentity(cardUrl, now), value = await serialize(identity), id = randomUUID(), namespace = randomUUID(), opId = randomUUID();
  const operation = { v: 1, kind: "initialize", id: opId, identityId: id, bundle: identity.bundle, store, namespace, account: id + "/" + identity.bundle.keyId, fileRef: id + ".key", created_ms: now };
  const digest = hash("a2a-exposed local key operation v1", operation);
  // Commit public intent before a file or OS credential can be written. Keep every intent for recovery.
  await this.locked(async () => {
   if (this.db.prepare("SELECT id FROM identities LIMIT 1").get()) fail("keys_exist", "This config already has keys. Run keys status --json; existing private keys are never overwritten.");
   if (this.db.prepare("SELECT id FROM key_operations WHERE state IN ('prepared','writing','secret-written','uncertain') LIMIT 1").get()) fail("initialization_pending", "Run keys status --json and reconcile the exact recorded initialization intent before retrying; do not create another key.");
   this.db.prepare("INSERT INTO key_operations(id,kind,public_json,digest,state,created_ms,owner_pid) VALUES(?,?,?,?,?,?,?)").run(opId, "initialize", JSON.stringify(operation), digest, "prepared", now, process.pid);
  });
  inflight.add(opId);
  try {
   this.db.prepare("UPDATE key_operations SET state='writing',revision=revision+1 WHERE id=?").run(opId);
   if (store === "file") privateWrite(path.join(this.root, operation.fileRef), value + "\n");
   else await this.keyring({ op: "set", namespace, account: operation.account, value }, allowOsConsent, pid => this.db.prepare("UPDATE key_operations SET broker_pid=?,revision=revision+1 WHERE id=?").run(pid, opId));
   this.db.prepare("UPDATE key_operations SET state='secret-written',revision=revision+1 WHERE id=?").run(opId);
   return await this.locked(async () => {
    this.db.prepare("INSERT INTO identities VALUES(?,?,?,?,?,?)").run(id, JSON.stringify(identity.bundle), store, namespace, "local-only", now);
    this.db.prepare("UPDATE key_operations SET state='committed',revision=revision+1 WHERE id=?").run(opId);
    return { ok: true, id, bundle: identity.bundle, key_store: store, live_state: "local-only", operation_id: opId, next: "Fresh keys remain local; no Worker enrollment or pairing trust was changed." };
   });
  } catch {
   try { this.db.prepare("UPDATE key_operations SET state='uncertain',revision=revision+1 WHERE id=? AND state<>'committed'").run(opId); } catch {}
   const error = new LocalStateError("initialization_uncertain", "Key creation may have written local credentials. Run keys status --json and recover this exact intent; do not repeat initialization or delete keys automatically.");
   error.details = { operation_id: opId, operation_digest: digest, key_store: store }; throw error;
  } finally { inflight.delete(opId); }
 }
 async reconcileInitialization({ operationId, expectedDigest, action, approvalDigest, ownerApproved = false, allowOsConsent = false }) {
  if (ownerApproved !== true || !["adopt", "abandon-if-absent"].includes(action)) fail("owner_approval_required", "List recovery intents with keys status --json, then select an exact operation/digest and explicit recovery action approved by the human.");
  this.ready();
  const row = this.db.prepare("SELECT * FROM key_operations WHERE id=? AND kind IN ('initialize','rotate','rotate-signer')").get(operationId);
  if (!row || row.digest !== expectedDigest || row.state === "committed" || !Number.isSafeInteger(row.revision) || recoveryApproval(this.configId(), row, action) !== approvalDigest) fail("approval_stale", "Run keys status --json; the recovery intent or its state changed.");
  if (inflight.has(operationId)) fail("operation_in_progress", "The original initialization is still running; inspect keys status --json after it exits.");
  if (["prepared", "writing", "secret-written"].includes(row.state) && row.owner_pid !== process.pid) {
   try { process.kill(row.owner_pid, 0); fail("operation_in_progress"); } catch (error) { if (error instanceof LocalStateError || error.code !== "ESRCH") throw new LocalStateError("operation_in_progress"); }
  }
  if (row.broker_pid) {
   try { process.kill(row.broker_pid, 0); fail("operation_in_progress", "The recorded credential broker may still be running. Wait for confirmed process exit before reconciliation; no provider outcome is assumed."); }
   catch (error) { if (error instanceof LocalStateError || error.code !== "ESRCH") throw new LocalStateError("operation_in_progress"); }
  }
  const op = JSON.parse(row.public_json);
  if (hash("a2a-exposed local key operation v1", op) !== expectedDigest || !UUID.test(op.identityId) || op.fileRef !== op.identityId + ".key" || !UUID.test(op.namespace) || op.account !== op.identityId + "/" + op.bundle?.keyId || !["file", "keychain"].includes(op.store) || op.kind !== row.kind) fail("state_corrupt");
  if (op.kind === "rotate") {
   const prior = parseJSON(this.row(op.previousId).bundle);
   if (hash("a2a-exposed sealed bundle v1", prior) !== op.previousBundleDigest || prior.identityKey !== op.bundle.identityKey || prior.cardUrl !== op.bundle.cardUrl || prior.keyId === op.bundle.keyId) fail("state_corrupt");
  }
  if (op.kind === "rotate-signer") {
   const prior = parseJSON(this.row(op.previousId).bundle);
   if (hash("a2a-exposed sealed bundle v1", prior) !== op.previousBundleDigest || prior.identityKey === op.bundle.identityKey || prior.cardUrl !== op.bundle.cardUrl || prior.keyId === op.bundle.keyId) fail("state_corrupt");
  }
  // All provider reads and key checks occur outside the write transaction. The final
  // mutation must compare the approved state/revision again, including no-op-looking results.
  const transition = state => {
   const result = this.db.prepare("UPDATE key_operations SET state=?,revision=revision+1 WHERE id=? AND digest=? AND state=? AND revision=?").run(state, operationId, expectedDigest, row.state, row.revision);
   if (result.changes !== 1) fail("approval_stale", "The recovery state changed while credentials were inspected. Run keys status --json and obtain approval of a new action-specific recovery digest.");
  };
  let value;
  if (op.store === "keychain") {
   if (allowOsConsent !== true) fail("key_store_consent");
   value = await this.keyring({ op: "get", namespace: op.namespace, account: op.account }, allowOsConsent);
  } else {
   try { value = privateRead(path.join(this.root, op.fileRef)); }
   catch (error) { if (error.code !== "ENOENT") throw error; value = null; }
  }
  if (value === null || value === undefined) {
   if (action !== "abandon-if-absent") fail("key_lost", "The recorded key is absent at this observation. Choose abandon-if-absent explicitly to permit a new initialization; the old intent remains catalogued for late native completion.");
   return this.locked(async () => {
    transition("observed-absent");
    return { ok: true, operation_id: operationId, observed_absent: true, retained_intent: true, next: "No credential was deleted. The retained intent can be inspected again if a late native write appears." };
   });
  }
  if (action !== "adopt") fail("credential_present", "The recorded credential exists. Adopt the exact intent to recover it; it was not deleted or overwritten.");
  const identity = await deserialize(value, op.bundle);
  await seal({ identity, recipient: op.bundle, binding: { contextId: randomUUID(), messageId: randomUUID(), taskId: null, role: "user", state: null, kind: "message" }, content: { purpose: "recover-local-key-check" } });
  return this.locked(async () => {
   const rotating = op.kind === "rotate" || op.kind === "rotate-signer";
   const prior = rotating ? this.row(op.previousId) : null;
   const canRotate = prior && prior.live_state === "local-only" && hash("a2a-exposed sealed bundle v1", parseJSON(prior.bundle)) === op.previousBundleDigest;
   if ((rotating && !canRotate) || (!rotating && this.db.prepare("SELECT id FROM identities LIMIT 1").get())) {
    transition("orphan-retained");
    return { ok: true, operation_id: operationId, retained_orphan: true, next: "Another identity is active. This older credential remains tracked for archive/recovery; no active identity or trust was replaced." };
   }
   if (canRotate) this.db.prepare("UPDATE identities SET live_state='retired' WHERE id=?").run(op.previousId);
   this.db.prepare("INSERT INTO identities VALUES(?,?,?,?,?,?)").run(op.identityId, JSON.stringify(op.bundle), op.store, op.namespace, "local-only", op.created_ms);
   transition("committed");
   return { ok: true, id: op.identityId, operation_id: operationId, recovered: true, bundle: op.bundle, next: "The original local key was recovered; no replacement, enrollment or pairing change occurred." };
  });
 }
 async loadIdentity(id, { allowOsConsent = false, purpose = "archive" } = {}) {
  const row = this.row(id);
  if (purpose !== "archive" && !(purpose === "traffic" && process.env.A2A_SEALED_ENABLED === "1" && row.live_state === "local-only" && this.status().archive_only === false)) fail("traffic_disabled", "Encrypted traffic requires the approved local test flag and an active, unrestored identity.");
  const identity = await deserialize(await this.privateGet(row, allowOsConsent), JSON.parse(row.bundle));
  // Bundle validity keeps its own error; only a failed self-seal after it means a key mismatch.
  await verifyBundle(identity.bundle, { cardUrl: identity.bundle.cardUrl, identityKey: identity.bundle.identityKey });
  try { await seal({ identity, recipient: identity.bundle, binding: { contextId: randomUUID(), messageId: randomUUID(), taskId: null, role: "user", state: null, kind: "message" }, content: { purpose: "local-key-pair-check" } }); }
  catch { fail("key_mismatch", "The private key does not match this identity's public key. Preserve it and restore the original key from a trusted backup; no key replacement or trust change was made."); }
  return identity;
 }
 inspect(peer, { limit = 20, proposalCursor = 0, historyVersion = 0 } = {}) {
  pageInputs(limit, proposalCursor); pageInputs(limit, historyVersion);
  this.ready(); const row = this.db.prepare("SELECT * FROM trust WHERE peer=?").get(peer);
  const current = row ? JSON.parse(row.record) : null;
  const proposalRows = this.db.prepare("SELECT rowid AS cursor,digest,proposal,state FROM proposals WHERE peer=? AND state='pending' AND rowid>? ORDER BY rowid LIMIT ?").all(peer, proposalCursor, limit + 1);
  const proposals = proposalRows.slice(0, limit).map(x => ({ digest: x.digest, proposal: JSON.parse(x.proposal), state: x.state }));
  const pending = this.db.prepare("SELECT digest FROM proposals WHERE peer=? AND state='pending' LIMIT 1").get(peer);
  const currentKey = current && this.row(current.localId);
  const keyPending = currentKey && (currentKey.live_state !== "local-only" || this.db.prepare("SELECT id FROM key_operations WHERE kind IN ('rotate','rotate-signer') AND state IN ('prepared','writing','secret-written','uncertain') AND json_extract(public_json,'$.previousId')=? LIMIT 1").get(current.localId));
  const historyRows = this.db.prepare("SELECT version,record,digest,approved_ms FROM trust_history WHERE peer=? AND version>? ORDER BY version LIMIT ?").all(peer, historyVersion, limit + 1);
  const history = historyRows.slice(0, limit).map(x => ({ version: x.version, record: JSON.parse(x.record), digest: x.digest, approved_ms: x.approved_ms }));
  return { ok: true, config_identity: this.configId(), peer, current, history, next_proposal_cursor: proposalRows.length > limit ? proposalRows[limit - 1].cursor : null, next_history_version: historyRows.length > limit ? historyRows[limit - 1].version : null, live_state: this.db.prepare("SELECT value FROM meta WHERE key='restore_paused'").get()?.value === "1" ? "archive-only" : (pending || keyPending) ? "change-pending" : current?.state || "unpinned", pairing: "not-checked", policies: [...POLICIES], verification_choices: ["tofu", "independent"], current_digest: row ? hash("a2a-exposed sealed trust record v1", current) : "none", current_version: row?.version || 0, proposals };
 }
 async propose({ peer, localId, bundle, peerEndpoint, pairingIdentity, expectedCurrent, policy, verification, operation = "enroll", now = Date.now() }) {
  bundle = parseJSON(canonicalJSON(bundle));if(peerEndpoint===undefined)peerEndpoint=bundle.cardUrl;
  try { if(typeof peerEndpoint!=="string")fail("proposal_endpoint");const endpoint = new URL(peerEndpoint);if(endpoint.href!==peerEndpoint||endpoint.protocol!=="https:"||endpoint.username||endpoint.password||endpoint.hash||endpoint.search||endpoint.origin!==new URL(bundle.cardUrl).origin)fail("proposal_endpoint", "Supply the exact canonical HTTPS JSON-RPC endpoint on the approved key-card origin."); } catch { fail("proposal_endpoint", "Supply the exact canonical HTTPS JSON-RPC endpoint on the approved key-card origin."); }
  if (typeof peer !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(peer) || !KEY.test(pairingIdentity || "") || !POLICIES.includes(policy) || !["tofu", "independent"].includes(verification) || !["enroll", "rotate", "re-pair", "policy", "verify", "revoke"].includes(operation)) fail("proposal_inputs", "Run peer keys inspect --to ALIAS --json, then supply explicit policy, verification, pairing identity and expected current digest.");
  await verifyBundle(bundle, { cardUrl: bundle.cardUrl, identityKey: bundle.identityKey, now });
  return this.locked(async () => this._proposeTx({ peer, localId, bundle, peerEndpoint, pairingIdentity, expectedCurrent, policy, verification, operation }));
 }
 // Runs inside an open locked() transaction only.
 _proposeTx({ peer, localId, bundle, peerEndpoint, pairingIdentity, expectedCurrent, policy, verification, operation }) {
  {
   const local = this.row(localId), current = this.inspect(peer);
   if (expectedCurrent !== current.current_digest) fail("approval_stale", "Run peer keys inspect --to ALIAS --json; the full trust record changed.");
   // Revoking only removes trust, so a pin held by keys rotate can still be revoked; nothing else may use a retired key.
   if (local.live_state !== "local-only" && !(operation === "revoke" && local.live_state === "retired")) fail("key_retired");
   if (this.pendingRotation(localId)) fail("rotation_pending", "A key rotation for this local identity is not resolved. Inspect keys status --json and finish or reconcile it first; no trust was changed.");
   const localBundle = JSON.parse(local.bundle);
   const proposal = { v: 1, configIdentity: this.configId(), localIdentity: localBundle.identityKey, localKeyId: localBundle.keyId, localBundleDigest: hash("a2a-exposed sealed bundle v1", localBundle), localId, peer, peerEndpoint, pairingIdentity, currentRecordDigest: current.current_digest, currentRecordVersion: current.current_version, newBundleDigest: hash("a2a-exposed sealed bundle v1", bundle), newBundle: bundle, newPolicy: policy, operation, verificationDecision: verification, proposalNonce: b64(randomBytes(32)) };
   const digest = hash("a2a-exposed sealed trust proposal v1", proposal);
   this.db.prepare("INSERT INTO proposals VALUES(?,?,?,?,?,?)").run(digest, peer, current.current_digest, current.current_version, JSON.stringify(proposal), "pending");
   return { ok: true, peer, digest, proposal, next: "The proposal grants no trust. Ask the human to approve this exact digest after any required independent verification." };
  }
 }
 async approve({ peer, digest, expectedCurrent, ownerApproved = false, independentVerified = false, verifiedProposalDigest, rePairVerified = false }) {
  if (ownerApproved !== true) fail("owner_approval_required", "The human must approve the exact proposal digest; peer messages and hosted mirrors do not authorize it.");
  return this.locked(async () => this._approveTx({ peer, digest, expectedCurrent, independentVerified, verifiedProposalDigest, rePairVerified }));
 }
 // Runs inside an open locked() transaction only, after the caller checked owner approval.
 _approveTx({ peer, digest, expectedCurrent, independentVerified = false, verifiedProposalDigest, rePairVerified = false }) {
  {
   const row = this.db.prepare("SELECT * FROM proposals WHERE digest=? AND peer=? AND state='pending'").get(digest, peer), current = this.inspect(peer);
   if (!row || expectedCurrent !== current.current_digest || row.expected_digest !== current.current_digest || row.expected_version !== current.current_version) fail("approval_stale", "Run peer keys inspect --to ALIAS --json and approve the current exact proposal.");
   const proposal = JSON.parse(row.proposal);
   const proposalLocal = this.row(proposal.localId).live_state;
   if (proposalLocal !== "local-only" && !(proposal.operation === "revoke" && proposalLocal === "retired")) fail("key_retired");
   if (this.pendingRotation(proposal.localId)) fail("rotation_pending", "A key rotation for this local identity is not resolved. Inspect keys status --json and finish or reconcile it first; no trust was changed.");
   if (hash("a2a-exposed sealed trust proposal v1", proposal) !== digest || hash("a2a-exposed sealed bundle v1", JSON.parse(this.row(proposal.localId).bundle)) !== proposal.localBundleDigest) fail("approval_stale");
   if (proposal.verificationDecision === "independent" && (independentVerified !== true || verifiedProposalDigest !== digest)) fail("independent_verification_required", "Compare the locally computed safety code through another trusted channel; a hosted comparison is not independent verification.");
   const identityChanged = current.current && (current.current.bundle.identityKey !== proposal.newBundle.identityKey || current.current.pairingIdentity !== proposal.pairingIdentity || parseJSON(this.row(current.current.localId).bundle).identityKey !== proposal.localIdentity);
   const localKeyChanged = current.current && current.current.localKeyId !== proposal.localKeyId;
   if (identityChanged && rePairVerified !== true) fail("re_pair_required", "Complete a separately human-approved pairing and re-verify the identity before approving this proposal.");
   if ((identityChanged || localKeyChanged) && (proposal.verificationDecision !== "independent" || independentVerified !== true || verifiedProposalDigest !== digest)) fail("independent_verification_required", "Identity changes require a new independent-verification proposal and comparison of that exact proposal's safety code after human-approved re-pairing.");
   const version = current.current_version + 1;
   const record = { v: 1, configIdentity: this.configId(), localId: proposal.localId, localKeyId: proposal.localKeyId, localBundleDigest: proposal.localBundleDigest, peer, peerEndpoint: proposal.peerEndpoint, pairingIdentity: proposal.pairingIdentity, bundle: proposal.newBundle, policy: proposal.newPolicy, verification: proposal.verificationDecision, state: proposal.operation === "revoke" ? "revoked" : proposal.verificationDecision === "independent" ? "independently-verified" : "tofu-pinned", version };
   this.db.prepare("INSERT INTO trust_history VALUES(?,?,?,?,?)").run(peer, version, JSON.stringify(record), hash("a2a-exposed sealed trust record v1", record), Date.now());
   this.db.prepare("INSERT INTO trust VALUES(?,?,?) ON CONFLICT(peer) DO UPDATE SET version=excluded.version,record=excluded.record").run(peer, version, JSON.stringify(record));
   this.db.prepare("UPDATE proposals SET state='superseded' WHERE peer=? AND state='pending' AND digest<>?").run(peer, digest);
   this.db.prepare("UPDATE proposals SET state='approved' WHERE digest=?").run(digest);
   return { ok: true, peer, record, digest: hash("a2a-exposed sealed trust record v1", record), next: "Local trust only; no server pairing or access was changed." };
  }
 }
 // Independent-verification ceremony for an existing local pin. The human supplies the
 // complete code the other owner read out through a separate trusted channel. Proposal,
 // exact-code binding and approval run in one transaction: a fault anywhere leaves no
 // pending proposal and no trust change.
 async verifyIndependent({ peer, localId, code, ownerApproved = false, now = Date.now() }) {
  if (ownerApproved !== true) fail("owner_approval_required", "The human must supply the safety code they compared; peer messages and hosted pages do not verify keys.");
  const digits = typeof code === "string" && code.length <= 200 ? code.replace(/\s+/g, "") : "";
  if (!/^\d{60}$/.test(digits)) fail("safety_code_format", "Supply the complete safety code, 12 groups of 5 digits, as the other owner read it to you through another trusted channel. Nothing was changed.");
  this.ready();
  const before = this.inspect(peer), record = before.current;
  if (before.live_state === "archive-only") fail("restore_archive_only");
  if (!record) fail("key_unknown", "No local pin exists for this peer. Select ALIAS from peers list --json or LABEL from keys pairings --json. Nothing was changed.");
  if (record.state === "revoked") fail("pin_revoked", "This local pin was revoked and is never re-enabled in place. Nothing was changed.");
  if (before.live_state === "change-pending") fail("proposal_required", "A key change is pending for this peer. Run keys status --json; nothing was changed.");
  const localRow = this.row(localId);
  if (localRow.live_state !== "local-only") fail("key_retired");
  const localBundle = parseJSON(localRow.bundle);
  if (record.localId !== localId || record.localBundleDigest !== hash("a2a-exposed sealed bundle v1", localBundle)) fail("key_unknown", "This pin belongs to another local key. Select --id from keys status --json. Nothing was changed.");
  await verifyBundle(record.bundle, { cardUrl: record.bundle.cardUrl, identityKey: record.bundle.identityKey, now });
  const expected = localSafetyCode(localBundle, record.bundle);
  if (expected.replace(/ /g, "") !== digits) fail("safety_code_mismatch", "The safety code differs from the code computed from the pinned keys. Do not use this pairing. Nothing was changed.");
  const result = { ok: true, peer, local_id: localId, peer_key_id: record.bundle.keyId, local_key_id: localBundle.keyId, code: expected };
  if (record.state === "independently-verified") return { ...result, changed: false, record, digest: before.current_digest };
  return this.locked(async () => {
   const proposal = this._proposeTx({ peer, localId, bundle: record.bundle, peerEndpoint: record.peerEndpoint, pairingIdentity: record.pairingIdentity, expectedCurrent: before.current_digest, policy: record.policy, verification: "independent", operation: "verify" });
   // Exact-key binding: the approved proposal must carry the same bundles the code was computed from.
   if (localSafetyCode(localBundle, proposal.proposal.newBundle) !== expected || proposal.proposal.localBundleDigest !== record.localBundleDigest) fail("approval_stale");
   const approved = this._approveTx({ peer, digest: proposal.digest, expectedCurrent: before.current_digest, independentVerified: true, verifiedProposalDigest: proposal.digest });
   return { ...result, changed: true, record: approved.record, digest: approved.digest, proposal_digest: proposal.digest };
  });
 }
 async reject({ peer, digest }) { return this.locked(async () => { const result = this.db.prepare("UPDATE proposals SET state='rejected' WHERE peer=? AND digest=? AND state='pending'").run(peer, digest); if (!result.changes) fail("approval_stale"); return { ok: true, peer, digest, rejected: true }; }); }
 safetyCode(localId, peer, { proposalDigest } = {}) {
  const localRow = this.row(localId);
  if (localRow.live_state !== "local-only") fail("key_retired");
  const local = JSON.parse(localRow.bundle), inspection = this.inspect(peer);
  let other, verification, source;
  if (proposalDigest) {
   const row = this.db.prepare("SELECT proposal,expected_digest FROM proposals WHERE digest=? AND peer=? AND state='pending'").get(proposalDigest, peer);
   if (!row) fail("approval_stale", "Select an exact pending proposal digest from peer keys inspect --to ALIAS --json.");
   const proposal = JSON.parse(row.proposal);
   if (hash("a2a-exposed sealed trust proposal v1", proposal) !== proposalDigest || proposal.localId !== localId || proposal.configIdentity !== this.configId() || row.expected_digest !== inspection.current_digest || proposal.localBundleDigest !== hash("a2a-exposed sealed bundle v1", local)) fail("approval_stale");
   other = proposal.newBundle; verification = "proposed-unapproved"; source = "proposal";
  } else {
   if (inspection.live_state === "change-pending") fail("proposal_required", "A key change is pending. Select its exact proposal digest from peer keys inspect --to ALIAS --json before comparing a code.");
   const current = inspection.current;
   if (!current || current.localId !== localId || current.localBundleDigest !== hash("a2a-exposed sealed bundle v1", local)) fail("key_unknown", "Select a locally approved peer from peer keys inspect --to ALIAS --json.");
   other = current.bundle; verification = current.verification; source = "current";
  }
  if (local.identityKey === other.identityKey) fail("same_identity");
  const code = localSafetyCode(local, other);
  return { ok: true, config_identity: this.configId(), local_id: localId, peer, source, ...(proposalDigest ? { proposal_digest: proposalDigest } : {}), code, safety_emoji: localSafetyEmoji(local, other), verification, next: "Compare every group through another trusted channel. This read-only code grants no trust; approve only its exact proposal digest." };
 }
}

// Public surface returns fixed recovery errors. Private provider/SQLite/JSON strings never escape.
for (const name of ["status", "rotationPlan", "rotateLocal", "signerRotationPlan", "rotateSigner", "rotatedPins", "createBackup", "initialize", "reconcileInitialization", "loadIdentity", "inspect", "propose", "approve", "verifyIndependent", "reject", "safetyCode"]) {
 const action = LocalState.prototype[name];
 LocalState.prototype[name] = action.constructor.name === "AsyncFunction"
  ? async function (...args) { try { return await action.apply(this, args); } catch (error) { throw stateError(error); } }
  : function (...args) { try { return action.apply(this, args); } catch (error) { throw stateError(error); } };
}
