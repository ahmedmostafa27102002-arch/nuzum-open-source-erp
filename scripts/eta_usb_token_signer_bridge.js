/**
 * Signing is deliberately disabled here. The former bridge only encoded a hash as Base64
 * and did not use PKCS#11 or a taxpayer certificate. Configure an audited signing service
 * before setting ETA_SIGNER_BRIDGE_URL.
 */
console.error('ETA signer unavailable: this repository does not include a real PKCS#11/CAdES-BES implementation.');
process.exit(1);
