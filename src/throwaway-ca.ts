import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { bits, commonName, ECDSA_SHA256, explicit, extension, integer, keyId, octets, oid, pem, seq, spki, tlv, TRUE, utcTime } from "@yourcanvas/protocol/der";

const SUBJECT_KEY_ID = "2.5.29.14";
const KEY_USAGE = "2.5.29.15";
const SUBJECT_ALT_NAME = "2.5.29.17";
const BASIC_CONSTRAINTS = "2.5.29.19";
const AUTHORITY_KEY_ID = "2.5.29.35";
const EXTENDED_KEY_USAGE = "2.5.29.37";
const SERVER_AUTHENTICATION = "1.3.6.1.5.5.7.3.1";
const DIGITAL_SIGNATURE = 0x80;
const KEY_CERT_SIGN = 0x04;
const CRL_SIGN = 0x02;

interface RunCertificates {
  authority: string;
  cert: string;
  key: string;
}

function certificate(o: { issuer: Buffer; subject: Buffer; key: KeyObject; issuerKey: KeyObject; signer: KeyObject; extensions: Buffer[]; from: Date; until: Date }): Buffer {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01; // positive, and no leading zero
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    o.issuer,
    seq(utcTime(o.from), utcTime(o.until)),
    o.subject,
    spki(o.key),
    explicit(3, seq(
      ...o.extensions,
      extension(SUBJECT_KEY_ID, false, octets(keyId(o.key))),
      extension(AUTHORITY_KEY_ID, false, seq(tlv(0x80, keyId(o.issuerKey)))),
    )),
  );
  return seq(tbs, ECDSA_SHA256, bits(sign("sha256", tbs, { key: o.signer, dsaEncoding: "der" })));
}

export function runCertificates(name: string, days = 7): RunCertificates {
  // Real time, not the engine's clock: the guest's TLS checks the dates against its own clock, set from the host's.
  const from = new Date(Date.now() - 3600_000);
  const until = new Date(Date.now() + days * 86_400_000);
  const authority = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const forwarder = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const authorityName = commonName(`yourcanvas assistant engine, ${name}`);
  const authorityCert = certificate({
    issuer: authorityName, subject: authorityName, key: authority.publicKey, issuerKey: authority.publicKey, signer: authority.privateKey, from, until,
    extensions: [
      extension(BASIC_CONSTRAINTS, true, seq(TRUE)),
      extension(KEY_USAGE, true, bits(Buffer.from([KEY_CERT_SIGN | CRL_SIGN]), 1)),
    ],
  });
  const forwarderCert = certificate({
    issuer: authorityName, subject: commonName("127.0.0.1"), key: forwarder.publicKey, issuerKey: authority.publicKey, signer: authority.privateKey, from, until,
    extensions: [
      extension(BASIC_CONSTRAINTS, true, seq()),
      extension(KEY_USAGE, true, bits(Buffer.from([DIGITAL_SIGNATURE]), 7)),
      extension(EXTENDED_KEY_USAGE, false, seq(oid(SERVER_AUTHENTICATION))),
      extension(SUBJECT_ALT_NAME, false, seq(tlv(0x87, Buffer.from([127, 0, 0, 1])), tlv(0x82, Buffer.from("localhost")))),
    ],
  });
  return {
    authority: pem(authorityCert),
    cert: pem(forwarderCert),
    key: forwarder.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}
