import { NameDialog } from "@/components/name-dialog";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useRoute } from "@/lib/router";
import { useLoginErrorToast } from "@/lib/session";
import { NotFound, ViewerSkeleton } from "@/viewer/status-screens";
import { lazy, Suspense } from "react";

const LandingPage = lazy(() => import("@/landing/landing-page").then((m) => ({ default: m.LandingPage })));
const ImprintPage = lazy(() => import("@/legal/imprint-page").then((m) => ({ default: m.ImprintPage })));
const PrivacyPage = lazy(() => import("@/legal/privacy-page").then((m) => ({ default: m.PrivacyPage })));
const AccountPage = lazy(() => import("@/account/account-page").then((m) => ({ default: m.AccountPage })));
const ActivatePage = lazy(() => import("@/account/activate-page").then((m) => ({ default: m.ActivatePage })));
const AuthorizePage = lazy(() =>
  import("@/account/authorize-page").then((m) => ({ default: m.AuthorizePage })),
);
const FolderPage = lazy(() => import("@/landing/folder-page").then((m) => ({ default: m.FolderPage })));
const DocViewer = lazy(() => import("@/viewer/doc-viewer").then((m) => ({ default: m.DocViewer })));

export function App() {
  const route = useRoute();
  useLoginErrorToast();
  return (
    <TooltipProvider delayDuration={300}>
      <Suspense
        fallback={route.name === "doc" ? <ViewerSkeleton /> : <div className="min-h-svh bg-surface" />}
      >
        {route.name === "landing" && <LandingPage />}
        {route.name === "imprint" && <ImprintPage />}
        {route.name === "privacy" && <PrivacyPage />}
        {route.name === "account" && <AccountPage />}
        {route.name === "activate" && <ActivatePage code={route.code} />}
        {route.name === "authorize" && <AuthorizePage request={route.request} error={route.error} />}
        {route.name === "doc" && (
          <DocViewer
            key={route.id}
            id={route.id}
            page={route.page}
            version={route.version}
            edit={route.edit}
            editToken={route.editToken}
          />
        )}
        {route.name === "folder" && <FolderPage key={route.id} id={route.id} token={route.token} />}
        {route.name === "not-found" && <NotFound />}
      </Suspense>
      <NameDialog />
      <Toaster
        position="bottom-right"
        closeButton
        offset={{ bottom: "var(--sd-toast-offset, 24px)" }}
        mobileOffset={{ bottom: "var(--sd-toast-offset, 16px)" }}
      />
    </TooltipProvider>
  );
}
