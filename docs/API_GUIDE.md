# Lumina GraphQL API Consumer Guide

This guide helps you build a client against the Lumina GraphQL API. It covers worked examples for common tasks, the pagination contract, the error model, and subscription usage.

## Partial data and response compression

Optional nested relationships such as `Transaction.account`, `Transaction.operations`,
and the account transaction/operation lists are nullable. If one lookup fails,
GraphQL returns the parent data with that field set to `null` and includes the
resolver error in the response's `errors` array. Core records and pagination
containers remain non-null because a failure to read them is not meaningfully
renderable as a partial row.

Responses larger than 1 KiB are gzip or deflate compressed when the client sends
an appropriate `Accept-Encoding` header. A representative 20-transaction JSON
response measured 6,454 bytes uncompressed and 283 bytes with gzip level 6,
a 95.6% reduction. Compression is applied to HTTP responses, not WebSocket
frames or CSV export streams.

## Getting Started
diff --git a/src/app/dashboard/settings/privacy/page.test.ts b/src/app/dashboard/settings/privacy/page.test.ts
index 9c94434..23ce65d 100644
--- a/src/app/dashboard/settings/privacy/page.test.ts
+++ b/src/app/dashboard/settings/privacy/page.test.ts
@@ -27,5 +27,6 @@ test("PrivacyPage — hydration guard skeleton-to-content transition", async ()
   const { container } = render(createElement(Providers, null, createElement(PrivacyPage)));
   assert.ok(!container.innerHTML.includes('aria-hidden="true"'), "Skeleton should be gone");
   assert.ok(container.textContent?.includes("Cookie & Privacy Preferences"), "Content should be visible");
+  assert.ok(container.textContent?.includes("Delete my account"), "Delete account section should be visible");
   cleanup();
 });
diff --git a/src/app/dashboard/settings/privacy/page.tsx b/src/app/dashboard/settings/privacy/page.tsx
index 8f33adf..b282edb 100644
--- a/src/app/dashboard/settings/privacy/page.tsx
+++ b/src/app/dashboard/settings/privacy/page.tsx
@@ -3,6 +3,7 @@
 import React, { useState, useEffect } from "react";
 import { ShieldCheck } from "lucide-react";
 import { CookieConsentSettings } from "@/components/settings/CookieConsentSettings";
+import { DeleteAccountSection } from "@/components/settings/DeleteAccountSection";
 import { useI18n } from "@/contexts/I18nContext";
 import { SettingsSectionSkeleton } from "@/components/ui/Skeleton";
 import rawStyles from "../settings.module.css";
@@ -51,6 +52,8 @@ export default function PrivacyPage() {
           <CookieConsentSettings />
         </div>
       </div>
+
+      <DeleteAccountSection />
     </div>
   );
 }
diff --git a/src/app/dashboard/settings/settings.module.css b/src/app/dashboard/settings/settings.module.css
index 6ac7d8f..bb143b3 100644
--- a/src/app/dashboard/settings/settings.module.css
+++ b/src/app/dashboard/settings/settings.module.css
@@ -311,3 +311,39 @@
     margin-left: 0;
   }
 }
+
+/* Destructive-action ("danger zone") card */
+.dangerCard {
+  background: rgba(127, 29, 29, 0.12);
+  border: 1px solid rgba(239, 68, 68, 0.35);
+  border-radius: 14px;
+  overflow: hidden;
+}
+
+.dangerCardHeader {
+  display: flex;
+  align-items: flex-start;
+  gap: 12px;
+  padding: 20px 24px 16px;
+  border-bottom: 1px solid rgba(239, 68, 68, 0.2);
+}
+
+.dangerCardIcon {
+  width: 34px;
+  height: 34px;
+  border-radius: 8px;
+  background: rgba(239, 68, 68, 0.12);
+  border: 1px solid rgba(239, 68, 68, 0.3);
+  display: flex;
+  align-items: center;
+  justify-content: center;
+  color: #f87171;
+  flex-shrink: 0;
+}
+
+.dangerList {
+  margin: 0;
+  padding-left: 18px;
+  font-size: 13px;
+  line-height: 1.6;
+}
diff --git a/src/components/audit/AuditTrail.tsx b/src/components/audit/AuditTrail.tsx
index 4926735..bee42a8 100644
--- a/src/components/audit/AuditTrail.tsx
+++ b/src/components/audit/AuditTrail.tsx
@@ -94,6 +94,7 @@ export function AuditTrail() {
     settings_change: t.eventTypes.settings_change,
     transaction: t.eventTypes.transaction,
     export: t.eventTypes.export,
+    account_deletion_requested: t.eventTypes.account_deletion_requested,
   };
 
   const eventTypeColors: Record<AuditEvent["eventType"], string> = {
@@ -105,6 +106,7 @@ export function AuditTrail() {
     settings_change: "bg-purple-500/10 text-purple-400 border-purple-500/20",
     transaction: "bg-cyan-500/10 text-cyan-400 border-cyan-500/20",
     export: "bg-indigo-500/10 text-indigo-400 border-indigo-500/20",
+    account_deletion_requested: "bg-red-500/10 text-red-400 border-red-500/20",
   };
 
   return (
diff --git a/src/components/settings/DeleteAccountSection.test.tsx b/src/components/settings/DeleteAccountSection.test.tsx
new file mode 100644
index 0000000..37d4b8d
--- /dev/null
+++ b/src/components/settings/DeleteAccountSection.test.tsx
@@ -0,0 +1,75 @@
+import assert from "node:assert/strict";
+import test from "node:test";
+import React, { createElement } from "react";
+import "@/test-utils/jsdom-setup";
+import { render, cleanup, waitFor } from "@testing-library/react";
+import userEvent from "@testing-library/user-event";
+import { I18nProvider } from "@/contexts/I18nContext";
+import { isDeletionConfirmed } from "@/lib/account-deletion";
+
+Object.assign(globalThis, { React });
+
+// Imported lazily so the jsdom/.css shims are installed before the CSS module loads.
+type SectionModule = typeof import("./DeleteAccountSection");
+let DeleteAccountSection: SectionModule["DeleteAccountSection"];
+test.before(async () => {
+  ({ DeleteAccountSection } = await import("./DeleteAccountSection"));
+});
+
+test.afterEach(() => {
+  localStorage.clear();
+  cleanup();
+});
+
+const renderSection = () =>
+  render(createElement(I18nProvider, null, createElement(DeleteAccountSection)));
+
+test("isDeletionConfirmed requires the exact phrase (trimmed, case-sensitive)", () => {
+  assert.equal(isDeletionConfirmed("DELETE"), true);
+  assert.equal(isDeletionConfirmed("  DELETE "), true);
+  assert.equal(isDeletionConfirmed("delete"), false);
+  assert.equal(isDeletionConfirmed("DELET"), false);
+  assert.equal(isDeletionConfirmed(""), false);
+});
+
+test("DeleteAccountSection renders the danger zone and opens no modal by default", () => {
+  const { container } = renderSection();
+  assert.ok(container.textContent?.includes("Delete account"));
+  assert.ok(container.textContent?.includes("Delete my account"));
+  assert.equal(document.body.querySelector('[role="dialog"]'), null);
+});
+
+test("submit stays disabled until phrase typed AND acknowledgement checked", async () => {
+  const user = userEvent.setup();
+  const { getByText } = renderSection();
+  await user.click(getByText("Delete my account"));
+
+  const submit = getByText("Request deletion") as HTMLButtonElement;
+  assert.equal(submit.disabled, true);
+
+  const input = document.getElementById("delete-account-confirm") as HTMLInputElement;
+  await user.type(input, "DELETE");
+  assert.equal(submit.disabled, true, "phrase alone is not enough");
+
+  await user.click(document.body.querySelector('input[type="checkbox"]') as HTMLInputElement);
+  assert.equal(submit.disabled, false);
+
+  await user.clear(input);
+  await user.type(input, "delete");
+  assert.equal(submit.disabled, true, "wrong case disarms the button again");
+});
+
+test("confirmed submission shows a reference ID", async () => {
+  const user = userEvent.setup();
+  const { getByText } = renderSection();
+  await user.click(getByText("Delete my account"));
+  await user.type(document.getElementById("delete-account-confirm") as HTMLInputElement, "DELETE");
+  await user.click(document.body.querySelector('input[type="checkbox"]') as HTMLInputElement);
+  await user.click(getByText("Request deletion"));
+
+  await waitFor(
+    () => assert.ok(document.body.textContent?.includes("Deletion request received")),
+    { timeout: 3000 },
+  );
+  assert.match(document.body.textContent ?? "", /NW-DEL-/);
+});
diff --git a/src/components/settings/DeleteAccountSection.tsx b/src/components/settings/DeleteAccountSection.tsx
new file mode 100644
index 0000000..b1a35d5
--- /dev/null
+++ b/src/components/settings/DeleteAccountSection.tsx
@@ -0,0 +1,218 @@
+"use client";
+
+import React, { useState } from "react";
+import { AlertTriangle, CheckCircle2, Trash2 } from "lucide-react";
+import { Button } from "@/components/ui/Button";
+import { Modal } from "@/components/ui/Modal";
+import { useI18n } from "@/contexts/I18nContext";
+import {
+  ACCOUNT_DELETION_CONFIRM_PHRASE,
+  ACCOUNT_DELETION_MAX_REASON_LENGTH,
+  isDeletionConfirmed,
+  requestAccountDeletion,
+} from "@/lib/account-deletion";
+import { logger } from "@/lib/logger";
+import rawStyles from "@/app/dashboard/settings/settings.module.css";
+
+// CSS Modules resolve to undefined under the Node test runner (no bundler),
+// so fall back to an identity proxy there, same as the settings pages.
+const styles: Record<string, string> =
+  rawStyles ||
+  new Proxy({}, {
+    get: (_target, prop) => (typeof prop === "string" ? prop : ""),
+  });
+
+interface DeleteAccountSectionProps {
+  /** Passed through to the deletion request so support can verify the requester. */
+  email?: string;
+  walletAddress?: string;
+}
+
+type Status = "idle" | "submitting" | "success" | "error";
+
+/**
+ * Destructive-action ("danger zone") card for the privacy settings page.
+ * Opens a type-to-confirm modal, then files a deletion request through
+ * `requestAccountDeletion` (interim support-ticket flow, see that module).
+ */
+export function DeleteAccountSection({ email, walletAddress }: DeleteAccountSectionProps) {
+  const { messages } = useI18n();
+  const t = messages.settings.privacy.deleteAccount;
+
+  const [open, setOpen] = useState(false);
+  const [confirmation, setConfirmation] = useState("");
+  const [reason, setReason] = useState("");
+  const [acknowledged, setAcknowledged] = useState(false);
+  const [status, setStatus] = useState<Status>("idle");
+  const [referenceId, setReferenceId] = useState<string>();
+
+  const submitting = status === "submitting";
+  const succeeded = status === "success";
+  const canSubmit = isDeletionConfirmed(confirmation) && acknowledged && !submitting;
+
+  const reset = () => {
+    setConfirmation("");
+    setReason("");
+    setAcknowledged(false);
+    setStatus("idle");
+    setReferenceId(undefined);
+  };
+
+  const close = () => {
+    if (submitting) return;
+    setOpen(false);
+    // Keep the success state until the modal is gone, then clear everything.
+    reset();
+  };
+
+  const handleSubmit = async () => {
+    if (!canSubmit) return;
+    setStatus("submitting");
+    try {
+      const result = await requestAccountDeletion({
+        confirmation,
+        reason: reason.trim() || undefined,
+        email,
+        walletAddress,
+      });
+      setReferenceId(result.referenceId);
+      setStatus("success");
+    } catch (error) {
+      logger.error("account_deletion_request_failed", error);
+      setStatus("error");
+    }
+  };
+
+  return (
+    <>
+      <div className={styles.dangerCard} data-testid="delete-account-section">
+        <div className={styles.dangerCardHeader}>
+          <div className={styles.dangerCardIcon}>
+            <AlertTriangle size={18} />
+          </div>
+          <div>
+            <h2 className={styles.settingsCardTitle}>{t.title}</h2>
+            <p className={styles.settingsCardDesc}>{t.desc}</p>
+          </div>
+        </div>
+        <div className={styles.settingsCardBody}>
+          <div>
+            <p className={styles.settingsLabel}>{t.warningTitle}</p>
+            <ul className={`${styles.dangerList} text-slate-300`}>
+              {t.consequences.map((item) => (
+                <li key={item}>{item}</li>
+              ))}
+            </ul>
+          </div>
+          <div>
+            <Button variant="destructive" onClick={() => setOpen(true)}>
+              <Trash2 size={16} />
+              {t.openAction}
+            </Button>
+          </div>
+        </div>
+      </div>
+
+      <Modal
+        isOpen={open}
+        onClose={close}
+        title={succeeded ? t.successTitle : t.modalTitle}
+        size="sm"
+        preventClose={submitting}
+        footer={
+          succeeded ? (
+            <Button variant="secondary" onClick={close}>
+              {t.close}
+            </Button>
+          ) : (
+            <>
+              <Button variant="ghost" onClick={close} disabled={submitting}>
+                {t.cancel}
+              </Button>
+              <Button
+                variant="destructive"
+                onClick={handleSubmit}
+                disabled={!canSubmit}
+                aria-busy={submitting}
+              >
+                {submitting ? t.submitting : t.submit}
+              </Button>
+            </>
+          )
+        }
+      >
+        {succeeded ? (
+          <div className="space-y-4 text-center" role="status">
+            <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-400" />
+            <p>{t.successBody}</p>
+            <div className="rounded-xl border border-slate-700/50 p-3">
+              <p className="text-xs text-slate-400">{t.referenceId}</p>
+              <p className="mt-1 font-mono text-emerald-400">{referenceId}</p>
+            </div>
+          </div>
+        ) : (
+          <div className="space-y-4">
+            <p className="text-sm">{t.modalIntro}</p>
+
+            {status === "error" && (
+              <p role="alert" className="text-sm text-red-400">
+                {t.errorMessage}
+              </p>
+            )}
+
+            <div className={styles.modalField}>
+              <label htmlFor="delete-account-confirm" className={styles.modalLabel}>
+                {t.confirmLabel}
+              </label>
+              <input
+                id="delete-account-confirm"
+                type="text"
+                value={confirmation}
+                onChange={(e) => setConfirmation(e.target.value)}
+                placeholder={t.confirmPlaceholder}
+                className={styles.modalInput}
+                autoComplete="off"
+                autoCapitalize="off"
+                spellCheck={false}
+                disabled={submitting}
+                aria-describedby="delete-account-confirm-hint"
+              />
+              <p id="delete-account-confirm-hint" className="mt-1 text-xs text-slate-400">
+                {t.confirmHint}
+              </p>
+            </div>
+
+            <div className={styles.modalField}>
+              <label htmlFor="delete-account-reason" className={styles.modalLabel}>
+                {t.reasonLabel}
+              </label>
+              <textarea
+                id="delete-account-reason"
+                value={reason}
+                onChange={(e) => setReason(e.target.value)}
+                placeholder={t.reasonPlaceholder}
+                className={styles.modalInput}
+                maxLength={ACCOUNT_DELETION_MAX_REASON_LENGTH}
+                rows={3}
+                disabled={submitting}
+              />
+            </div>
+
+            <label className="flex items-start gap-2 text-sm">
+              <input
+                type="checkbox"
+                checked={acknowledged}
+                onChange={(e) => setAcknowledged(e.target.checked)}
+                disabled={submitting}
+                className="mt-1"
+              />
+              <span>{t.acknowledge}</span>
+            </label>
+          </div>
+        )}
+      </Modal>
+    </>
+  );
+}
+
+export { ACCOUNT_DELETION_CONFIRM_PHRASE };
diff --git a/src/lib/account-deletion.ts b/src/lib/account-deletion.ts
new file mode 100644
index 0000000..f336e9d
--- /dev/null
+++ b/src/lib/account-deletion.ts
@@ -0,0 +1,65 @@
+import { random } from "@/lib/seeded-rng";
+import { mockAuditService } from "@/lib/mock-audit";
+import { analytics } from "@/lib/analytics";
+
+/** The literal a user must type to arm the delete button. Deliberately not localised. */
+export const ACCOUNT_DELETION_CONFIRM_PHRASE = "DELETE";
+export const ACCOUNT_DELETION_MAX_REASON_LENGTH = 500;
+
+export interface AccountDeletionRequest {
+  /** Value the user typed into the confirmation field. */
+  confirmation: string;
+  /** Optional free-text reason (kept short, never required). */
+  reason?: string;
+  /** Contact details so support can verify and reply. */
+  email?: string;
+  walletAddress?: string;
+}
+
+export interface AccountDeletionResult {
+  referenceId: string;
+  /**
+   * "support-ticket": interim MVP, a deletion request is filed for support to action.
+   * "api": reserved for when the backend exposes a deletion endpoint.
+   */
+  mode: "support-ticket" | "api";
+}
+
+export function isDeletionConfirmed(input: string): boolean {
+  return input.trim() === ACCOUNT_DELETION_CONFIRM_PHRASE;
+}
+
+function generateReferenceId(): string {
+  const timestamp = Date.now().toString(36);
+  const rand = random().toString(36).slice(2, 7);
+  return `NW-DEL-${timestamp}-${rand}`.toUpperCase();
+}
+
+/**
+ * Files an account deletion request.
+ *
+ * INTERIM (support-ticket MVP): mirrors SupportForm, which also simulates its
+ * submission because no support backend exists yet. Swap the body of this
+ * function for the real call once the backend ships a deletion endpoint, e.g.
+ *
+ *   await apiRequest("/api/account", { method: "DELETE", body: { reason } });
+ *   return { referenceId: res.requestId, mode: "api" };
+ *
+ * Callers (DeleteAccountSection) do not need to change.
+ */
+export async function requestAccountDeletion(
+  request: AccountDeletionRequest,
+): Promise<AccountDeletionResult> {
+  if (!isDeletionConfirmed(request.confirmation)) {
+    throw new Error("Deletion not confirmed");
+  }
+
+  await new Promise((resolve) => setTimeout(resolve, 1200));
+
+  const referenceId = generateReferenceId();
+  // Never log the free-text reason or contact details, only that a request was made.
+  await mockAuditService.logEvent("account_deletion_requested", { referenceId });
+  analytics.track("account_deletion_requested", { mode: "support-ticket" });
+
+  return { referenceId, mode: "support-ticket" };
+}
diff --git a/src/lib/i18n/messages.ts b/src/lib/i18n/messages.ts
index 0c7c671..2d52d31 100644
--- a/src/lib/i18n/messages.ts
+++ b/src/lib/i18n/messages.ts
@@ -447,6 +447,29 @@ export interface AppMessages {
         title: string;
         desc: string;
       };
+      deleteAccount: {
+        title: string;
+        desc: string;
+        warningTitle: string;
+        consequences: string[];
+        openAction: string;
+        modalTitle: string;
+        modalIntro: string;
+        confirmLabel: string;
+        confirmHint: string;
+        confirmPlaceholder: string;
+        reasonLabel: string;
+        reasonPlaceholder: string;
+        acknowledge: string;
+        cancel: string;
+        submit: string;
+        submitting: string;
+        errorMessage: string;
+        successTitle: string;
+        successBody: string;
+        referenceId: string;
+        close: string;
+      };
     };
     strategies: {
       eyebrow: string;
@@ -750,6 +773,7 @@ export interface AppMessages {
       settings_change: string;
       transaction: string;
       export: string;
+      account_deletion_requested: string;
     };
     sortAscending: string;
     sortDescending: string;
@@ -1722,6 +1746,33 @@ export const dictionaries: Record<AppLocale, AppMessages> = {
           title: "Cookie & Privacy Preferences",
           desc: "Review your current consent status and adjust which cookie categories are active.",
         },
+        deleteAccount: {
+          title: "Delete account",
+          desc: "Permanently close your NeuroWealth account and request erasure of your data.",
+          warningTitle: "Before you continue",
+          consequences: [
+            "Withdraw any funds from your active strategies first. Deletion cannot be completed while a balance remains.",
+            "Your profile, preferences and activity history will be permanently removed.",
+            "This cannot be undone once our team has processed the request.",
+          ],
+          openAction: "Delete my account",
+          modalTitle: "Delete your account?",
+          modalIntro: "This sends a deletion request to our support team. Your account stays active until the request is processed, and we will contact you to verify it.",
+          confirmLabel: "Type DELETE to confirm",
+          confirmHint: "Type the word DELETE in capital letters.",
+          confirmPlaceholder: "DELETE",
+          reasonLabel: "Reason (optional)",
+          reasonPlaceholder: "Tell us why you are leaving",
+          acknowledge: "I understand this is permanent and that I should withdraw my funds first.",
+          cancel: "Cancel",
+          submit: "Request deletion",
+          submitting: "Submitting…",
+          errorMessage: "We could not submit your request. Please try again.",
+          successTitle: "Deletion request received",
+          successBody: "Our support team will contact you to verify your identity and complete the deletion. Keep your reference ID.",
+          referenceId: "Reference ID",
+          close: "Close",
+        },
       },
       strategies: {
         eyebrow: "Settings",
@@ -2039,6 +2090,7 @@ export const dictionaries: Record<AppLocale, AppMessages> = {
         settings_change: "Settings Changed",
         transaction: "Transaction",
         export: "Export",
+        account_deletion_requested: "Account Deletion Requested",
       },
       sortAscending: "Sort by date ascending",
       sortDescending: "Sort by date descending",
@@ -3204,6 +3256,33 @@ export const dictionaries: Record<AppLocale, AppMessages> = {
           title: "Préférences cookies & confidentialité",
           desc: "Consultez votre statut de consentement actuel et ajustez les catégories de cookies actives.",
         },
+        deleteAccount: {
+          title: "Supprimer le compte",
+          desc: "Fermez définitivement votre compte NeuroWealth et demandez l'effacement de vos données.",
+          warningTitle: "Avant de continuer",
+          consequences: [
+            "Retirez d'abord tous les fonds de vos stratégies actives. La suppression ne peut pas aboutir tant qu'un solde subsiste.",
+            "Votre profil, vos préférences et votre historique d'activité seront définitivement supprimés.",
+            "Cette action est irréversible une fois la demande traitée par notre équipe.",
+          ],
+          openAction: "Supprimer mon compte",
+          modalTitle: "Supprimer votre compte ?",
+          modalIntro: "Cette action envoie une demande de suppression à notre équipe support. Votre compte reste actif jusqu'au traitement de la demande, et nous vous contacterons pour la vérifier.",
+          confirmLabel: "Saisissez DELETE pour confirmer",
+          confirmHint: "Saisissez le mot DELETE en majuscules.",
+          confirmPlaceholder: "DELETE",
+          reasonLabel: "Motif (facultatif)",
+          reasonPlaceholder: "Dites-nous pourquoi vous partez",
+          acknowledge: "Je comprends que cette action est définitive et que je dois d'abord retirer mes fonds.",
+          cancel: "Annuler",
+          submit: "Demander la suppression",
+          submitting: "Envoi…",
+          errorMessage: "Nous n'avons pas pu envoyer votre demande. Veuillez réessayer.",
+          successTitle: "Demande de suppression reçue",
+          successBody: "Notre équipe support vous contactera pour vérifier votre identité et finaliser la suppression. Conservez votre identifiant de référence.",
+          referenceId: "Identifiant de référence",
+          close: "Fermer",
+        },
       },
       strategies: {
         eyebrow: "Paramètres",
@@ -3521,6 +3600,7 @@ export const dictionaries: Record<AppLocale, AppMessages> = {
         settings_change: "Paramètres modifiés",
         transaction: "Transaction",
         export: "Export",
+        account_deletion_requested: "Suppression de compte demandée",
       },
       sortAscending: "Trier par date croissante",
       sortDescending: "Trier par date décroissante",
diff --git a/src/lib/mock-audit.ts b/src/lib/mock-audit.ts
index 181ec26..25ba1d7 100644
--- a/src/lib/mock-audit.ts
+++ b/src/lib/mock-audit.ts
@@ -5,7 +5,7 @@ import { scrubPII } from "./logger";
 
 export interface AuditEvent {
     id: string;
-    eventType: "login" | "logout" | "signup" | "profile_update" | "password_change" | "settings_change" | "transaction" | "export";
+    eventType: "login" | "logout" | "signup" | "profile_update" | "password_change" | "settings_change" | "transaction" | "export" | "account_deletion_requested";
     actor: string;
     timestamp: Date;
     metadata: Record<string, unknown>;

The Lumina API is a GraphQL endpoint that exposes indexed Stellar network data — transactions, operations, accounts, and Soroban contract events.

**Endpoint:** `https://lumina-api.stellar.org/graphql`

**Subscriptions:** WebSocket at the same path: `wss://lumina-api.stellar.org/graphql`

**Authentication:** send an API key as `Authorization: Bearer lum_...`. See [`AUTHENTICATION.md`](AUTHENTICATION.md).

## Choosing a network

Every query and subscription takes an optional `network` argument as its **first**
argument. Omitted, it is the deployment's primary network — the behaviour every
client saw before the argument existed.

```graphql
query {
  transactions(network: TESTNET, limit: 10) {
    items { hash ledger }
    pageInfo { hasNextPage cursor }
  }
}
```

- Values are the uppercase `Network` enum: `MAINNET`, `TESTNET`, `FUTURENET`.
  Which of them exist depends on what the deployment configured — see
  [`MULTI_NETWORK.md`](MULTI_NETWORK.md).
- Naming a network the deployment does not serve is an error, not a silent
  fallback to the primary:

  ```json
  {
    "message": "Network \"RANKENET\" is not configured on this deployment. Configured networks: MAINNET, TESTNET.",
    "extensions": { "code": "BAD_USER_INPUT" }
  }
  ```

- Nested fields inherit the network from their parent: a transaction read for
  `TESTNET` resolves its `ledgerData`, `operations` and account against testnet,
  with no argument to repeat. Rows know which network they came from.
- Subscriptions take the same argument, and a notification for a different
  network is dropped before any rows are read — see
  [Subscriptions](#subscriptions).

## Pagination

Every list query in Lumina uses **keyset pagination**, not offset pagination. Keyset pagination is stable across concurrent writes — a page boundary does not shift as new data lands, and you will not see duplicate or missing rows across page boundaries.

### Pagination contract

Every paginated query — `transactions`, `operations`, `search`, `events`,
`customEvents`, `ledgers`, `accounts` — returns the same shape and follows the
same rules:

- `items: [T!]!` — the requested rows
- `pageInfo` with:
  - `hasNextPage: Boolean!` — true when a full page came back, so there may be
    more
  - `cursor: String` — a token for the next page, or `null` when the page is
    empty

To fetch the next page, pass the cursor back to the **same** query:

```graphql
{
  transactions(limit: 20, cursor: "...opaque token from previous page...")
}
```

The `transactions`, `operations`, `events`, and `customEvents` queries accept
`order: ASC` or `order: DESC` (default `DESC`). Ordering is by ledger sequence,
with a stable identifier as the tie-breaker, not by wall-clock `createdAt`.
Keep the same order when requesting subsequent pages; the cursor advances in
the selected direction.

### Limits

- **Default limit:** 20 items per page; nested account lists default to 10
- **Maximum limit:** 100 items. Larger limits are rejected with `BAD_USER_INPUT`.

### Aggregate limits

A few queries return a whole result set rather than a paginated page, so they
carry a row ceiling instead of a cursor: `networkStats`, `activityRollups`, and
`sponsoredAccounts`. Each accepts a `limit` (default and maximum 1000) and
rejects anything larger with `BAD_USER_INPUT`. The two time-series queries also
reject a range that *spans* more buckets than the limit — a truncated series
would be indistinguishable from a complete one — so a wider range must be
requested at `granularity: "day"` or split into smaller windows.

The ceiling exists because a response is assembled in memory before it is sent:
without it, memory would grow with the request rather than staying flat. See
[`docs/RESPONSE_MEMORY.md`](RESPONSE_MEMORY.md) for the measured ceiling.

## Common Queries

### Fetch recent transactions

The transaction list can be filtered before pagination. `successful` matches
the transaction result, `from` and `to` are inclusive ISO-8601 bounds on
`createdAt`, and `sourceAccount` matches the submitting account. Keep the same
filters and order when passing a cursor to the next page.

```graphql
query {
  transactions(
    successful: true
    from: "2026-01-01T00:00:00Z"
    to: "2026-01-31T23:59:59Z"
    sourceAccount: "G..."
    limit: 20
  ) {
    items {
      hash
      ledger
      createdAt
      sourceAccount
      successful
      feeCharged
      memo
      memoType
      operationCount
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

### Get a single transaction

```graphql
query GetTransaction($hash: String!) {
  transaction(hash: $hash) {
    hash
    ledger
    createdAt
    sourceAccount
    account {
      address
      sequence
    }
    feeCharged
    operationCount
    successful
    memo
    memoType
    operations {
      id
      type
      createdAt
      sourceAccount
      from
      to
      amount
      asset
    }
  }
}
```

### Search transactions by memo

Search ranks results by trigram similarity, not recency. An exact case-insensitive match always ranks first.

```graphql
query SearchTransactions($query: String!) {
  search(query: $query, limit: 20) {
    items {
      hash
      ledger
      createdAt
      memo
      sourceAccount
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

Example: searching for `"ORDER-4471"` returns exact matches first, then `"ORDER-4471-REFUND"`, then fuzzy matches like `"ORDR-4471"`.

### Fetch an account

```graphql
query GetAccount($address: String!) {
  account(address: $address) {
    address
    sequence
    subentryCount
    balances {
      assetType
      assetCode
      assetIssuer
      balance
      limit
    }
    flags {
      authRequired
      authRevocable
      authImmutable
      authClawbackEnabled
    }
    thresholds {
      lowThreshold
      medThreshold
      highThreshold
    }
    transactions(limit: 10) {
      hash
      createdAt
      memo
    }
    operations(limit: 10) {
      id
      type
      amount
      asset
    }
  }
}
```

### List indexed accounts

```graphql
query ListAccounts($orderBy: AccountOrder, $limit: Int!) {
  accounts(orderBy: $orderBy, limit: $limit) {
    items {
      address
      lastModifiedLedger
      subentryCount
      balances {
        assetCode
        assetIssuer
        balance
      }
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

**Only accounts the indexer has seen are listed.** This reads the `accounts`
table, which the indexer fills one row per address it encounters while
processing ledgers. It does not enumerate the network, so an account that exists
and holds balances but has never appeared in an indexed transaction or operation
is **not** in the listing. Fetch those with `account(address:)`, which falls back
to Horizon when a row is missing.

Treat the listing as a lower bound, not a directory of the network — and not a
leaderboard either. `RECENT_ACTIVITY` orders by the ledger an account was last
modified in, which is when the indexer last saw it, not how much it has
transacted. For an account that holds assets but does not transact, that number
measures nothing.

**Ordering** (`orderBy`, default `RECENT_ACTIVITY`):

| Order | Sorts by | Use for |
| --- | --- | --- |
| `RECENT_ACTIVITY` | `lastModifiedLedger` desc, then `address` asc | "Recently active accounts" |
| `ADDRESS` | `address` asc | Stable traversal, or a prefix range |

Both are total and stable, so paging terminates. **A cursor is only valid for the
order that issued it** — an `ADDRESS` cursor passed to `RECENT_ACTIVITY` (or the
reverse) is an `INVALID_CURSOR` error, not a silently wrong page.

Balances are a last-seen snapshot per address rather than ledger state: an
account that has not been seen since ledger N reports its balance as of N.

### List operations with filters

```graphql
query ListOperations($account: String, $type: OperationType, $asset: String) {
  operations(account: $account, type: $type, asset: $asset, limit: 20) {
    items {
      id
      type
      createdAt
      sourceAccount
      amount
      asset
      from
      to
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

**Asset filter format:**
- Native Stellar Lumens: `"XLM"` or `"native"`
- Issued asset: `"USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"`

The asset filter matches operations where the asset appears as a payment asset or either side of a trade.

### Build an account activity feed from effects

`effects` returns what each operation did to one account, newest first. Each
effect's `details` is typed by its effect type, so select the members you
render with inline fragments; types with no fields of their own have
`details: null`, and a type newer than the server comes through as
`UnrecognizedEffectDetails` with Horizon's raw JSON.

```graphql
query ActivityFeed($account: String!, $cursor: String) {
  effects(account: $account, limit: 20, cursor: $cursor) {
    items {
      id
      type
      createdAt
      operationId
      details {
        __typename
        ... on AccountBalanceEffectDetails { amount asset }
        ... on TradeEffectDetails { soldAmount soldAsset boughtAmount boughtAsset }
        ... on TrustlineEffectDetails { asset limit }
        ... on SignerEffectDetails { publicKey weight }
        ... on UnrecognizedEffectDetails { raw }
      }
    }
    pageInfo { hasNextPage cursor }
  }
}
```

Narrow to one type with `type`, e.g. only incoming payments:

```graphql
{
  effects(account: "GA...", type: ACCOUNT_CREDITED) {
    items { createdAt details { ... on AccountBalanceEffectDetails { amount asset } } }
    pageInfo { hasNextPage cursor }
  }
}
```

Pass `pageInfo.cursor` back as `cursor` for the next page (see
[Pagination](#pagination)). `account` is required: effects are read per
account, through the `(account, network, ledger, id)` index.

### Fetch asset detail with supply and volume series

One query returns everything a detail page needs — no separate supply, holder and chart round trips:

```graphql
query GetAssetDetail($asset: String!) {
  asset(
    asset: $asset
    from: "2026-01-01T00:00:00Z"
    to: "2026-01-31T00:00:00Z"
    bucketSeconds: 86400
  ) {
    asset
    code
    issuer
    native
    supply
    holders
    series {
      bucketStart
      bucketEnd
      volume
      operationCount
    }
  }
}
```

- `asset` uses the same format as the operations filter: `"XLM"` (or `"native"`) or `"CODE:ISSUER"`.
- `from`/`to` are ISO-8601 timestamps (defaults: trailing 30 days to now); `bucketSeconds` is the bucket width in seconds (default daily, minimum 60, at most 1000 buckets per call).
- Amounts (`supply`, per-bucket `volume`) are decimal strings, not floats, so large values never lose precision. Empty buckets report `"0"` volume with `operationCount: 0`.

**How supply is derived:** supply is `SUM(balance)` over every `accounts.balances` entry naming the asset, and holders is the count of those entries with balance greater than zero.

**Limitations:**

- Only indexed accounts count — the indexer writes accounts it has seen activity for, so a fresh or lagging database understates supply and holders.
- Balances are a last-seen snapshot per account, not point-in-time ledger state.
- Zero-balance trustlines are excluded from holders; unauthorized, frozen or clawed-back balances are included; buying/selling liabilities are not subtracted.
- Volume sums `amount` on operations matching the `operations(asset:)` predicate (payment asset or either side of an offer) bucketed by `created_at`. Operations without a numeric amount count toward `operationCount` but not `volume`, and operations from failed transactions are included.

### Query Soroban contract events

```graphql
query GetContractEvents($contractId: String!) {
  events(contractId: $contractId, limit: 20) {
    items {
      id
      type
      contractId
      ledger
      createdAt
      topics
      value
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

### Query Soroban contract storage entries

```graphql
query GetContractStorage(
  $contractId: String!
  $durability: ContractStorageDurability
  $keyPrefix: String
) {
  contractStorageEntries(
    contractId: $contractId
    durability: $durability
    keyPrefix: $keyPrefix
    limit: 20
  ) {
    items {
      key
      durability
      state
      value
      valueXdr
      lastModifiedLedger
      liveUntilLedger
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

- `key` is the **base64 XDR `LedgerKey`** that addresses the entry, so it can be
  passed straight back to Soroban `getLedgerEntries`. `keyPrefix` matches that
  string as a literal prefix (`%` and `_` in the prefix are escaped, so they
  cannot act as wildcards).
- `durability` is `PERSISTENT` or `TEMPORARY`; omit it for both.
- `value` is the decoded native value, JSON-encoded, and `valueXdr` is the raw
  base64 `LedgerEntryData` XDR. Both forms are returned for the same entry.
  Token amounts are exact: an `i128` that does not fit a JSON number is carried
  as a string, never rounded to a float.

#### Archived vs. absent

`state` is the distinction that matters, and it is the reason this query cannot
just omit old rows. Soroban **archives** a persistent entry when its TTL
expires: the contract still owns the state, but it is inaccessible until
restored. It is not deleted.

| Case | Result |
|---|---|
| Entry is live | `state: ACTIVE`, `value` and `valueXdr` present |
| Entry's TTL expired | `state: ARCHIVED`, row retained, `value`/`valueXdr` `null` |
| Key was never set | No entry at all — an empty `items` list |

So a client can tell "this contract has state that is archived" apart from "this
key holds nothing": the first returns an entry with `state: ARCHIVED`, the
second returns nothing. An archived entry reports no `value` rather than a stale
one, so a last-known read is never mistaken for current state — the `state` field
is what says which you are looking at.

Entries are ordered by last change, newest first, and paginated with a keyset
cursor on `key` exactly like the other list queries.

### Query custom-decoded contract events (if a schema is registered)

If a contract has a registered custom schema (see `docs/CUSTOM_SCHEMAS.md`), you can query decoded, typed fields:

```graphql
query GetCustomEvents($contractId: String!) {
  customEvents(
    contractId: $contractId
    event: "transfer"
    where: [
      { field: "amount", op: GT, value: "1000" }
      { field: "from", op: EQ, value: "GACCOUNT" }
    ]
    limit: 20
  ) {
    items {
      eventId
      contractId
      eventName
      ledger
      createdAt
      schemaVersion
      fields {
        name
        type
        value
      }
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

Filter operators:
- `EQ`, `NE` — equality (work on any field type)
- `GT`, `GTE`, `LT`, `LTE` — comparison (numeric fields only)

### Get the latest ledger

```graphql
query {
  latestLedger {
    sequence
    closedAt
    transactionCount
    operationCount
    baseFee
    baseReserve
  }
}
```

### Get a specific ledger

```graphql
query GetLedger($sequence: Int!) {
  ledger(sequence: $sequence) {
    sequence
    closedAt
    transactionCount
    operationCount
    baseFee
    baseReserve
  }
}
```

### List ledgers over a range

`ledger(sequence:)` answers for one ledger and `latestLedger` for the newest,
which is enough to open a detail page but not to draw a series. `ledgers` pages
back through them, newest first, and each row is identical to what
`ledger(sequence:)` returns for that sequence — so a chart and a detail page can
never disagree about a ledger.

```graphql
query LedgerThroughput($limit: Int!) {
  ledgers(limit: $limit) {
    items {
      sequence
      closedAt
      transactionCount
      operationCount
    }
    pageInfo {
      hasNextPage
      cursor
    }
  }
}
```

- Newest first, so the first page is the chain as it is now; page backwards for
  history.
- Page size is `limit` (default 20). Ledger rows are small, so 200–1000 is
  reasonable for a chart that only wants `sequence` and the two counts.
- Page until `hasNextPage` is false, then confirm with one more page: an empty
  `items` is the end of the data, not an error.
- Only indexed ledgers appear. A gap in the sequence means the indexer has not
  caught up — compare against `indexerStatus` before reading a gap as history.

### Check how current the data is

A cached index answers faster than the chain can, and is wrong the moment it
falls behind. `indexerStatus` is the number that lets a client say that out loud
— "12 ledgers behind", "showing cached data" — instead of presenting a stale
ledger as current.

```graphql
query {
  indexerStatus(network: TESTNET) {
    network
    latestIndexedLedger
    latestIndexedAt
    horizonLedger
    lagLedgers
    stale
    checkedAt
  }
}
```

- `lagLedgers` is Horizon's tip minus ours for **that** network; `stale` is true
  when the gap exceeds 20 ledgers, when nothing has been indexed yet, or when
  either side could not be read.
- `stale` is a label, not a gate: withholding data because it says so would turn
  a lagging indexer into a total outage. Labelled stale data beats no data.
- Neither side failing is an error. An unreachable Horizon or database comes
  back as `null` fields plus `stale: true` — the interesting moment for this
  query is exactly when something is wrong, and that is when a client most wants
  an answer rather than an error.

### Validate ledger range coverage

Before treating an empty range query as “nothing happened,” ask whether every
ledger in the requested inclusive interval is indexed:

```graphql
query {
  ledgerCoverage(network: TESTNET, startLedger: 1000, endLedger: 1100) {
    network
    startLedger
    endLedger
    complete
    indexedLedgerCount
    indexedRanges { startLedger endLedger }
    gaps { startLedger endLedger }
  }
}
```

`complete` is true only when the entire requested range is present. `indexedRanges`
and `gaps` are inclusive contiguous intervals, so a large missing span is
reported once rather than as one entry per ledger. A gap means the ledger is
not indexed; it may be beyond the current chain tip, so compare with
`indexerStatus.horizonLedger` when that distinction matters.

## Persisted queries

The server accepts automatic persisted queries (APQ): send the SHA-256 of your
document with the document itself the first time, and the hash alone afterwards.

```json
{
  "query": "{ latestLedger { sequence } }",
  "extensions": {
    "persistedQuery": {
      "version": 1,
      "sha256Hash": "af2c2c0d9e2a5b0f0f0f…"
    }
  }
}
```

| Response | Meaning | What to do |
| --- | --- | --- |
| `Persisted query not found` (`PERSISTED_QUERY_NOT_FOUND`) | The hash is not in the server's cache — a new process, a restarted cache, or a client that skipped the register step | Retry with the full document and the same `persistedQuery` extension; the server stores it under the hash |
| `Persisted queries are not supported` (`PERSISTED_QUERY_NOT_SUPPORTED`) | The deployment has APQ switched off | Send full documents; the hash will never be accepted |

Notes:

- The cache is in-memory and keyed by hash, so every server restart empties it
  and clients re-register on their next request. Registrations live seven days
  by default (`PERSISTED_QUERIES_TTL_SECONDS`).
- This is a cache, **not** a safelist. The server answers "I have seen this
  document", never "this document is allowed" — an allow-listed-persisted-queries
  deployment is a different feature and not what this is.

## Subscriptions

Subscribe to changes over WebSocket at the same endpoint. Subscriptions are available for new transactions and account activity.

### Subscribe to new transactions

```graphql
subscription {
  newTransaction {
    hash
    ledger
    createdAt
    sourceAccount
    successful
    memo
  }
}
```

Fires when a transaction is confirmed in a new ledger.

### Subscribe to account activity

```graphql
subscription AccountActivity($address: String!) {
  accountActivity(address: $address) {
    id
    type
    createdAt
    transactionHash
    sourceAccount
    from
    to
    amount
    asset
  }
}
```

Fires when an operation *touches* the account — either as the source or as a counterparty (payment recipient, offer participant, trust line author, etc.).

**Example client setup with `graphql-ws`:**

```typescript
import { createClient } from 'graphql-ws';
import WebSocket from 'ws';

const client = createClient({
  url: 'wss://lumina-api.stellar.org/graphql',
  webSocketImpl: WebSocket,
});

client.subscribe(
  {
    query: `subscription { newTransaction { hash ledger createdAt } }`,
  },
  {
    next: (msg) => console.log('New transaction:', msg.data),
    error: (err) => console.error('Subscription error:', err),
    complete: () => console.log('Subscription closed'),
  }
);
```

## Error Handling

The GraphQL API returns errors in the standard GraphQL error format. Each error has:

- `message` — a human-readable description
- `extensions.code` — a stable, machine-readable code

**Branch on `extensions.code`, never on `message`**: messages are for humans
and may be reworded at any time. The full taxonomy — which category each code
belongs to and what to do about it — is in
[`ERROR_CODES.md`](ERROR_CODES.md).

### Common error codes

| Code | Category | Meaning |
| --- | --- | --- |
| `BAD_USER_INPUT` | invalid input | The request named an unknown network, or contained an argument the server cannot use (bad asset filter, out-of-range page size, invalid custom-event filter) |
| `INVALID_CURSOR` | invalid input | A pagination cursor the server could not use — see [Pagination](#invalid-cursors-are-errors) |
| `QUERY_TOO_DEEP`, `QUERY_TOO_COMPLEX` | invalid input | The operation exceeds this deployment's depth or cost budget |
| `NOT_FOUND` | not found | The contract has no registered custom-event schema, or the event is not declared |
| `RATE_LIMITED` | rate limited | A request budget or the subscription ceiling turned the request away; wait `extensions.retryAfter` |
| `UNAUTHENTICATED` | authentication | API key is malformed, unknown, or revoked — see [`AUTHENTICATION.md`](AUTHENTICATION.md#authentication-errors) |
| `QUERY_TIMEOUT`, `REQUEST_TIMEOUT` | internal | The database or the HTTP request exceeded its time budget |
| `INTERNAL_SERVER_ERROR` | internal | Unexpected server failure; in production the message is masked and `extensions.correlationId` names the log entry |

Apollo and graphql-js add their own stable codes for malformed requests
(`GRAPHQL_PARSE_FAILED`, `GRAPHQL_VALIDATION_FAILED`, `BAD_REQUEST`,
`OPERATION_RESOLUTION_FAILURE`, `PERSISTED_QUERY_NOT_FOUND`,
`PERSISTED_QUERY_NOT_SUPPORTED`); they are listed with the rest in
[`ERROR_CODES.md`](ERROR_CODES.md#framework-codes).

### Example error response

```json
{
  "errors": [
    {
      "message": "Asset filter must be \"CODE:ISSUER\" (or \"XLM\" for the native asset), got \"USDC\".",
      "extensions": {
        "code": "BAD_USER_INPUT"
      }
    }
  ]
}
```

### Search-specific errors

Both search-input failures are `BAD_USER_INPUT`:

- **Empty query:** Search queries must not be empty or whitespace-only
- **Query too long:** Search queries have a maximum length to prevent performance issues

An invalid cursor is returned as `INVALID_CURSOR` on every paginated query,
search included — see [Pagination](#invalid-cursors-are-errors).

### Custom event filter errors

All of these are `BAD_USER_INPUT`; a missing registered schema or an undeclared
event is `NOT_FOUND`:

- **Invalid field:** The field does not exist in the contract's registered schema
- **Invalid operator:** The operator does not match the field type (e.g., `GT` on a string field)
- **Invalid value:** The value cannot be parsed as the declared type

## Authentication and Rate Limiting

The API is moving to API keys with per-key rate limits, rolled out in announced phases so existing clients have time to migrate. Requests without a key keep working under a smaller anonymous tier.

See [`AUTHENTICATION.md`](AUTHENTICATION.md) for how to get and send a key, the `X-RateLimit-*` headers, what to do when throttled, the anonymous tier's limits, and the migration timeline.

## Schema Introspection

The API supports GraphQL introspection, so you can query the schema itself:

```graphql
query {
  __schema {
    types {
      name
      description
      fields {
        name
        description
        type {
          name
          kind
        }
      }
    }
  }
}
```

Introspection is disabled when `NODE_ENV=production` unless `GRAPHQL_INTROSPECTION=true`; see [`SECURITY_HARDENING.md`](SECURITY_HARDENING.md), which also documents query depth/complexity limits.

Most GraphQL tools (Apollo Client, GraphQL CodeGen, etc.) use introspection to power code generation and IDE autocomplete.

Every query, argument, type field and enum value in the schema is documented, so the same descriptions come through the playground and through `__type { fields { description } }`. A few worth knowing before you read them:

- **Index or Horizon.** Each query's description says which it reads. `transaction(hash:)`, `account(address:)`, `asset(asset:)` and `contractSchema(contractId:)` fall back to Horizon; the listings do not, because there is nothing to fall back to.
- **Snapshot, not live state.** `Account` is what the indexer last saw, stamped with `lastModifiedLedger`. For a past ledger, pass `asOfLedger:` to `account(address:)`: it returns the latest state the indexer recorded at or before that ledger, with no Horizon fallback, and `null` when nothing was recorded. See [ACCOUNT_STATE_HISTORY.md](ACCOUNT_STATE_HISTORY.md) for what that does and does not guarantee. A Horizon-fallback `account(address:)` is current instead, so the two can disagree for an address the indexer has not caught up on.
- **Type-specific fields.** `Operation` is one flat type: `amount` is null on a `change_trust`, `funder` is null on a payment. Read the field you want, treat the rest as absent.
- **Custom event fields.** `CustomEvent.fields` carries one entry per field the registered schema declares, so an optional field the event omitted is `value: null` rather than missing. `contractSchema(contractId:)` returns the whole schema, so a client can discover names before querying data.

## API Versioning

The GraphQL schema is the public interface, versioned with the service under
the policy in [CHANGELOG.md](../CHANGELOG.md): breaking schema changes take a
major version, additions a minor one.

### Fetching the schema for a version

Every release `vX.Y.Z` on
[GitHub Releases](https://github.com/Lumeeena/lumina-backend/releases) carries
the exact schema that version serves:

| Asset | What it is |
| :--- | :--- |
| `schema.graphql` | The schema in SDL, with every description. |
| `schema.introspection.json` | The same schema as an introspection result (`{ "__schema": ... }`), for tools that read introspection rather than SDL. |
| `SHA256SUMS` | Checksums of both, in `sha256sum -c` format. |

Each asset has a stable URL per version, so old releases stay fetchable:

```bash
# A specific version (pin this in a generated client's build)
curl -fLO https://github.com/Lumeeena/lumina-backend/releases/download/v1.2.3/schema.graphql

# The latest release
curl -fLO https://github.com/Lumeeena/lumina-backend/releases/latest/download/schema.graphql

# With the GitHub CLI, including the checksums, then verify
gh release download v1.2.3 -R Lumeeena/lumina-backend -p 'schema.*' -p SHA256SUMS
sha256sum -c SHA256SUMS
```

A code generator can read the pinned URL directly, e.g. in a GraphQL Code
Generator `codegen.yml`:

```yaml
schema: https://github.com/Lumeeena/lumina-backend/releases/download/v1.2.3/schema.graphql
```

### Which version is a server running?

`GET /health` reports it as `version`; fetch the release with that tag. The
startup log line carries it as well.

```bash
curl -s https://<host>/health | jq -r .version   # e.g. 1.2.3 -> release v1.2.3
```

A version without a release (anything built from an untagged commit) has no
published schema; the schema at any commit is `graphql-server/src/schema.graphql`
in the repository at that commit. Maintainers: cutting a release is described
in [RELEASING.md](RELEASING.md).

## Support

For issues or questions:
- **GitHub:** https://github.com/Lumeeena/lumina-backend/issues
- **Authentication and API keys:** `docs/AUTHENTICATION.md`
- **Schema reference:** `docs/CUSTOM_SCHEMAS.md`
- **Examples:** this guide

## Account lifecycle history

`accountLifecycle` returns indexed creation and merge operations for the address
itself, newest first, including accounts already merged away and repeated
creation/merge cycles. No current account snapshot is required.

```graphql
query {
  accountLifecycle(address: "G...", network: MAINNET, limit: 20) {
    items {
      id type createdAt transactionHash sourceAccount
      createdAccount funder startingBalance mergeDestination
    }
    pageInfo { hasNextPage cursor }
  }
}
```

Pass the returned cursor to `accountLifecycle(cursor:)` with the same address
and network to continue. Limits must be between 1 and 100.
`createdAccount`, `funder`, and `startingBalance` identify creation; the balance
is an exact decimal string in XLM. `mergeDestination` is Horizon's `into`
address, receiving the removed source account's remaining XLM; the merge
operation does not supply an amount. These decoded fields are also available
on ordinary operation queries.

This query matches Horizon's `account` field for both lifecycle types. Operations
funding other addresses or receiving another account's merge are not the queried
address's own lifecycle. Existing `operations(account:)` keeps its submitting
account semantics. Empty results mean no matching indexed history. Existing
JSONB rows are decoded at read time, so no migration or reindex is required.

## Market Data Queries

The market queries read indexed offers, trades and liquidity pools, so every
example below is runnable against a deployment that has ingested those tables.
All five share the network-argument conventions of the rest of this guide:
omit `network` to read the primary network, and pass `Network.TESTNET` for the
test network.

### orderBook — current aggregated book for a pair

`orderBook` aggregates indexed offers into price levels, bids and asks sorted
best-first, and is a snapshot of the latest indexed ledger rather than live
network state. `depth` bounds levels per side (default 100, maximum 1000).

```graphql
query Book {
  orderBook(network: TESTNET, baseAsset: "XLM", counterAsset: "USDC:GA5Z...KZVN", depth: 20) {
    bids { price amount offerCount }
    asks { price amount offerCount }
    indexedAt
  }
}
```

```json
{
  "data": {
    "orderBook": {
      "bids": [{ "price": "0.0931", "amount": "15250.0000000", "offerCount": 3 }],
      "asks": [{ "price": "0.0934", "amount": "9800.0000000", "offerCount": 2 }],
      "indexedAt": "2027-01-04T12:00:05Z"
    }
  }
}
```

### priceHistory — OHLC candles for a pair

`priceHistory` returns `[PriceCandle!]!` buckets between `from` and `to`
(defaults: the 30 days ending now). `bucketSeconds` ranges from 60 to 86400;
buckets with no trades are present with null OHLC fields so gaps are
distinguishable from missing data.

```graphql
query Candles($from: String!) {
  priceHistory(
    network: TESTNET
    baseAsset: "XLM"
    counterAsset: "USDC:GA5Z...KZVN"
    from: $from
    bucketSeconds: 3600
  ) {
    time open high low close volume
  }
}
```

Variables:

```json
{ "from": "2027-01-01T00:00:00Z" }
```

Sample response:

```json
{
  "data": {
    "priceHistory": [
      { "time": "2027-01-01T00:00:00Z", "open": "0.0930", "high": "0.0936", "low": "0.0929", "close": "0.0933", "volume": "41210.0000000" },
      { "time": "2027-01-01T01:00:00Z", "open": null, "high": null, "low": null, "close": null, "volume": "0" }
    ]
  }
}
```

### liquidityPools — browse pools by reserve size

`liquidityPools` pages by reserve size using the shared `PageInfo` cursor
contract; `limit` defaults to 20 and is capped at 100. `includeTotalCount`
opt-in adds the matching count.

```graphql
query Pools($cursor: String) {
  liquidityPools(network: TESTNET, limit: 10, cursor: $cursor, includeTotalCount: true) {
    items { id assetA assetB fee reserveA reserveB totalShares }
    pageInfo { hasNextPage cursor totalCount }
  }
}
```

Sample response:

```json
{
  "data": {
    "liquidityPools": {
      "items": [
        {
          "id": "pool-123",
          "assetA": "XLM",
          "assetB": "USDC:GA5Z...KZVN",
          "fee": 30,
          "reserveA": "1250000.0000000",
          "reserveB": "116800.0000000",
          "totalShares": "382910.4419000"
        }
      ],
      "pageInfo": { "hasNextPage": true, "cursor": "eyJ...", "totalCount": 57 }
    }
  }
}
```

### liquidityPool — one pool by id

`liquidityPool` returns `LiquidityPool` or `null` for an unknown id.

```graphql
query Pool($id: String!) {
  liquidityPool(network: TESTNET, poolId: $id) {
    id assetA assetB fee reserveA reserveB totalShares
  }
}
```

Variables: `{ "id": "pool-123" }`. The response shape matches an `items[]`
entry above under `data.liquidityPool`.

### accountLiquidityPools — pools one account participates in

`accountLiquidityPools` returns pools where `account` holds shares, and each
item additionally carries `shareAmount` for that account. It pages by reserve
size with the same cursor contract; `limit` is capped at 100.

```graphql
query AccountPools($account: String!, $cursor: String) {
  accountLiquidityPools(network: TESTNET, account: $account, limit: 10, cursor: $cursor) {
    items { id assetA assetB fee reserveA reserveB totalShares shareAmount }
    pageInfo { hasNextPage cursor }
  }
}
```

Variables:

```json
{ "account": "GBUK...AYVVL" }
```

Sample response:

```json
{
  "data": {
    "accountLiquidityPools": {
      "items": [
        {
          "id": "pool-123",
          "assetA": "XLM",
          "assetB": "USDC:GA5Z...KZVN",
          "fee": 30,
          "reserveA": "1250000.0000000",
          "reserveB": "116800.0000000",
          "totalShares": "382910.4419000",
          "shareAmount": "4102.2200000"
        }
      ],
      "pageInfo": { "hasNextPage": false }
    }
  }
}
```
