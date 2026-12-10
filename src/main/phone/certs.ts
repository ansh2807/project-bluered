/**
 * Local HTTPS for the phone companion. Phones only allow the microphone,
 * notifications and "install app" on secure pages, and a LAN address is never
 * trusted by default — so this PC runs its own tiny certificate authority.
 * The user installs that CA on the phone once; the CA key never leaves this PC.
 * The CA lives for 10 years; only the server certificate is re-issued when the
 * PC's Wi-Fi address changes, so the phone never has to re-install anything.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import forge from 'node-forge';

export interface PhoneCerts { caCert: string; caKey: string; serverCert: string; serverKey: string; ips: string[]; issued: string }

export function lanIps(): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (/vEthernet|VirtualBox|VMware|WSL|Docker|Hyper-V|Loopback/i.test(name)) continue;
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal && !/^169\.254\./.test(n.address)) out.push(n.address);
  }
  return out;
}

const serial = () => '01' + crypto.randomBytes(8).toString('hex');

function makeCa() {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 3600_000);
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 86_400_000);
  const attrs = [{ name: 'commonName', value: `BlueRed Local CA (${os.hostname()})` }, { name: 'organizationName', value: 'BlueRed' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true }, { name: 'subjectKeyIdentifier' }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { caCert: forge.pki.certificateToPem(cert), caKey: forge.pki.privateKeyToPem(keys.privateKey) };
}

function makeServer(caCertPem: string, caKeyPem: string, ips: string[]) {
  const ca = forge.pki.certificateFromPem(caCertPem);
  const caKey = forge.pki.privateKeyFromPem(caKeyPem);
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 3600_000);
  cert.validity.notAfter = new Date(Date.now() + 397 * 86_400_000); // phones reject server certs valid > 398 days
  cert.setSubject([{ name: 'commonName', value: ips[0] ?? 'localhost' }]);
  cert.setIssuer(ca.subject.attributes);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 2, value: os.hostname() }, ...['127.0.0.1', ...ips].map((ip) => ({ type: 7, ip }))] },
  ]);
  cert.sign(caKey, forge.md.sha256.create());
  return { serverCert: forge.pki.certificateToPem(cert), serverKey: forge.pki.privateKeyToPem(keys.privateKey) };
}

export function ensureCerts(file: string): PhoneCerts {
  let stored: PhoneCerts | null = null;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const ips = lanIps();
  const expiresSoon = stored ? forge.pki.certificateFromPem(stored.serverCert).validity.notAfter.getTime() < Date.now() + 30 * 86_400_000 : true;
  if (stored && stored.ips.join(',') === ips.join(',') && !expiresSoon) return stored;
  const ca = stored ? { caCert: stored.caCert, caKey: stored.caKey } : makeCa();
  const next: PhoneCerts = { ...ca, ...makeServer(ca.caCert, ca.caKey, ips), ips, issued: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
  return next;
}

/** DER bytes of the CA for phones that want a .crt download. */
export function caDer(pem: string): Buffer {
  return Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(forge.pki.certificateFromPem(pem))).getBytes(), 'binary');
}
