import type { Api, MailboxAddress } from "@mirror/protocol";
import { apiRequest } from "./api";

export function mailboxLabel(address: MailboxAddress): string {
  return address.label ? `${address.label} · ${address.address}` : address.address;
}

export const mailboxApi = {
  addresses: () => apiRequest("GET /api/me/mailboxes"),
  create: (body: Api["POST /api/me/mailboxes"]["body"]) =>
    apiRequest("POST /api/me/mailboxes", { body }),
  startClaim: (address: string) =>
    apiRequest("POST /api/me/mailboxes/claims", { body: { address } }),
  confirmClaim: (address: string, code: string) =>
    apiRequest("POST /api/me/mailboxes/claims/confirm", { body: { address, code } }),
  remove: (addressId: string) =>
    apiRequest("DELETE /api/me/mailboxes/:addressId", { params: { addressId } }),
  messages: (addressId: string) =>
    apiRequest("GET /api/me/mailboxes/:addressId/messages", { params: { addressId } }),
  message: (addressId: string, messageId: string) =>
    apiRequest("GET /api/me/mailboxes/:addressId/messages/:messageId", {
      params: { addressId, messageId },
    }),
};

export const adminMailboxApi = {
  addresses: (id: string) => apiRequest("GET /api/users/:id/mailboxes", { params: { id } }),
  assign: (id: string, address: string) =>
    apiRequest("POST /api/users/:id/mailboxes", { params: { id }, body: { address } }),
};
