import { useCallback } from "react";
import { toast_mapper, ToastType } from "../config/toast";
import { useAuth } from "../context/AuthProvider";
import { useToast } from "../context/ToastProvider";

/** View-only accounts: no uploads, downloads, deletes or other changes. */
const RESTRICTED_EMAILS = ["demo@mds.com"];

const RESTRICTED_TOASTS = {
  upload: ToastType.UPLOAD_DISABLED,
  download: ToastType.DOWNLOAD_DISABLED,
  change: ToastType.VIEW_ONLY,
};

export const useRestrictedAccount = () => {
  const { firebaseUser } = useAuth();
  const { toast } = useToast();
  const isRestricted = RESTRICTED_EMAILS.includes(
    firebaseUser?.email?.toLowerCase() ?? "",
  );

  const showRestricted = useCallback(
    (action: keyof typeof RESTRICTED_TOASTS) => {
      toast({
        ...toast_mapper[RESTRICTED_TOASTS[action]],
        // A fixed id stops repeated clicks from stacking toasts
        id: `restricted-${action}`,
      });
    },
    [toast],
  );

  return { isRestricted, showRestricted };
};
