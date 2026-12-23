// The one-time wallet binding: the EVM wallet (secp256k1) signs a message that
// commits to the account's post-quantum keys. After this the wallet key is
// never used for requests again.
import { sha384Hex } from "./bytes";

export interface BindingFields {
  address: string;
  ownerPubkey: string; // base64url
  agentPubkey: string;
  encryptionPubkey: string;
}

export function bindingMessage(f: BindingFields): string {
  return [
    "focalmessenger account binding v1",
    `address: ${f.address.toLowerCase()}`,
    `owner key: ${sha384Hex(f.ownerPubkey)}`,
    `agent key: ${sha384Hex(f.agentPubkey)}`,
    `encryption key: ${sha384Hex(f.encryptionPubkey)}`,
  ].join("\n");
}
