/**
 * 认证与密钥派生（服务端 / 查看器共用）。
 *
 * 口令校验：scrypt(password, salt) -> authKey（服务端只存 authKey 的哈希值，
 * 即 authKey 本身；客户端用同一 salt 现算），再用 HMAC-SHA256 对挑战串做证明。
 * 会话密钥：X25519 临时 ECDH + HKDF-SHA256，服务端 Ed25519 身份签名防止中间人。
 */
import {
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";

export const PROTOCOL_VERSION = 1;

export function makeNonce(bytes = 24) {
  return randomBytes(bytes).toString("base64");
}

export function makeEcdhPair() {
  const pair = generateKeyPairSync("x25519");
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicB64: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
}

export function publicKeyFromB64(b64) {
  return createPublicKey({ key: Buffer.from(String(b64), "base64"), format: "der", type: "spki" });
}

export function signChallenge(privateKeyPem, { serverNonce, epoch, identityPub, serverEcdhPub }) {
  const payload = `lan-remote-v1|${serverNonce}|${epoch}|${identityPub}|${serverEcdhPub}`;
  return sign(null, Buffer.from(payload), createPrivateKey(privateKeyPem)).toString("base64");
}

export function verifyChallenge(publicKeyPem, fields, signatureB64) {
  const payload = `lan-remote-v1|${fields.serverNonce}|${fields.epoch}|${fields.identityPub}|${fields.serverEcdhPub}`;
  return verify(
    null,
    Buffer.from(payload),
    createPublicKey(publicKeyPem),
    Buffer.from(String(signatureB64), "base64")
  );
}

export function proofString({ serverNonce, clientNonce, viewerId, epoch }) {
  return `${serverNonce}|${clientNonce}|${viewerId}|${epoch}`;
}

export function makeProof(authKey, fields) {
  return createHmac("sha256", authKey).update(proofString(fields)).digest("base64");
}

export function verifyProof(authKey, fields, proofB64) {
  const expected = Buffer.from(makeProof(authKey, fields), "base64");
  const actual = Buffer.from(String(proofB64), "base64");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function deriveSessionKey(privateKey, peerPublicB64, serverNonce, clientNonce) {
  const shared = diffieHellman({
    privateKey,
    publicKey: publicKeyFromB64(peerPublicB64),
  });
  const salt = Buffer.from(`${serverNonce}|${clientNonce}`, "utf8");
  const info = Buffer.from("lan-remote-v1", "utf8");
  return Buffer.from(hkdfSync("sha256", shared, salt, info, 32));
}

/**
 * 双向各一把密钥。AES-GCM 的 nonce 在同一密钥下绝不能重复；如果收发共用
 * 一把 key，双方各自随机的 4 字节前缀仍有碰撞概率。按方向拆 key 后，
 * 每条方向独立计数，nonce 空间互不影响。
 */
export function deriveSessionKeys(privateKey, peerPublicB64, serverNonce, clientNonce, role) {
  const shared = diffieHellman({
    privateKey,
    publicKey: publicKeyFromB64(peerPublicB64),
  });
  const salt = Buffer.from(`${serverNonce}|${clientNonce}`, "utf8");
  const serverToClient = Buffer.from(
    hkdfSync("sha256", shared, salt, Buffer.from("lan-remote-v1|server-to-client", "utf8"), 32)
  );
  const clientToServer = Buffer.from(
    hkdfSync("sha256", shared, salt, Buffer.from("lan-remote-v1|client-to-server", "utf8"), 32)
  );
  return role === "server"
    ? { send: serverToClient, recv: clientToServer }
    : { send: clientToServer, recv: serverToClient };
}

export function safeEqualString(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}
