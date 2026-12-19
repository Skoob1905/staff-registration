import { useAuth } from "../context/AuthProvider";
import { AgenciesButton } from "./ui/AgenciesButton";
import { AssignButton } from "./ui/AssignButton";
import { DeleteButton } from "./ui/DeleteButton";
import { SendLinkButton } from "./ui/SendLinkButton";
import { TagsButton } from "./ui/TagsButton";
import { UnassignButton } from "./ui/UnassignButton";
import { useRestrictedAccount } from "../hooks/useRestrictedAccount";

interface ActionButtonContainerProps {
  handleDelete?: () => void;
  handleUnassign?: () => void;
  handleTags?: () => void;
  handleAgencies?: () => void;
  handleAssign?: () => void;
  handleSendLink?: () => void;
}

export const ActionButtonContainer = ({
  handleDelete,
  handleUnassign,
  handleTags,
  handleAgencies,
  handleAssign,
  handleSendLink,
}: ActionButtonContainerProps) => {
  const { role } = useAuth();
  const { isRestricted, showRestricted } = useRestrictedAccount();

  if (role !== "super") return null;

  const guard = (action?: () => void) =>
    action &&
    (() => (isRestricted ? showRestricted("change") : action()));

  return (
    <div
      className="animate-cascade"
      style={{ animationDelay: "100ms" }}
    >
      <div className="mt-3 flex items-center gap-2 border-t border-zinc-100 pt-3">
        {handleAgencies && <AgenciesButton onClick={guard(handleAgencies)!} />}
        {handleTags && <TagsButton onClick={guard(handleTags)!} />}
        {handleUnassign && <UnassignButton onClick={guard(handleUnassign)!} />}
        {handleAssign && <AssignButton onClick={guard(handleAssign)!} />}
        {handleSendLink && <SendLinkButton onClick={guard(handleSendLink)!} />}
        {handleDelete && <DeleteButton onClick={handleDelete} />}
      </div>
    </div>
  );
};
