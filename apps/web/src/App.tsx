import { NameDialog } from "@/components/name-dialog";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useRoute } from "@/lib/router";
import { NotFound, ViewerSkeleton } from "@/viewer/status-screens";
import { lazy, Suspense } from "react";

const LandingPage = lazy(() => import("@/landing/landing-page").then((m) => ({ default: m.LandingPage })));
const DocViewer = lazy(() => import("@/viewer/doc-viewer").then((m) => ({ default: m.DocViewer })));

export function App() {
  const route = useRoute();
  return (
    <TooltipProvider delayDuration={300}>
      <Suspense
        fallback={route.name === "doc" ? <ViewerSkeleton /> : <div className="min-h-svh bg-surface" />}
      >
        {route.name === "landing" && <LandingPage />}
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
        {route.name === "not-found" && <NotFound />}
      </Suspense>
      <NameDialog />
      <Toaster position="bottom-center" closeButton />
    </TooltipProvider>
  );
}
