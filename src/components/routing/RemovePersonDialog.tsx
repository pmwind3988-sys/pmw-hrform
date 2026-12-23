/**
 * RemovePersonDialog.tsx — take somebody out of the Approval Directory.
 *
 * Whoever reports to them is handed to the person above in the same action,
 * because once the row is gone nothing says who that was and their requests
 * would keep going to the old address.
 */
import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Stack,
} from "@mui/material";
import { handoverOf, handoverProblem } from "../../utils/approverHandover";
import { directoryEmailKey, type ApprovalDirectoryRow } from "../../utils/approvalDirectorySchema";
import PersonEmailField from "./PersonEmailField";

/** Names listed in full before the rest are counted. */
const MAX_NAMES = 6;

interface RemovePersonDialogProps {
  /** The person to remove, or null when closed. */
  person: ApprovalDirectoryRow | null;
  rows: ApprovalDirectoryRow[];
  removing: boolean;
  onClose: () => void;
  /** `newApprover` is "" when nobody reports to them. */
  onRemove: (person: ApprovalDirectoryRow, newApprover: string) => void;
}

export default function RemovePersonDialog({ person, rows, removing, onClose, onRemove }: RemovePersonDialogProps) {
  const [newApprover, setNewApprover] = useState("");

  useEffect(() => {
    if (person) setNewApprover(handoverOf(rows, person).successor?.email ?? "");
    // Only when it opens: a refresh behind the dialog must not undo a choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [person]);

  const handover = person ? handoverOf(rows, person) : null;
  const people = handover?.people ?? [];
  const problem = person && people.length > 0 ? handoverProblem(rows, person, newApprover) : "";
  const name = person?.personName || person?.personEmail || "";
  const key = directoryEmailKey(newApprover);
  const chosen = rows.find((row) => directoryEmailKey(row.personEmail) === key);
  const chosenName = chosen?.personName || newApprover.trim();
  const takesOver = people.some((row) => directoryEmailKey(row.personEmail) === key);
  const names = people.slice(0, MAX_NAMES).map((row) => row.personName || row.personEmail).join(", ")
    + (people.length > MAX_NAMES ? ` and ${people.length - MAX_NAMES} more` : "");

  return (
    <Dialog open={!!person} onClose={removing ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontWeight: 700 }}>Remove {name || "this person"}?</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2 }}>
          {people.length === 0 ? (
            <DialogContentText sx={{ fontSize: "0.875rem" }}>
              They will be taken out of the directory. Nobody reports to them, so nobody else is affected.
            </DialogContentText>
          ) : (
            <>
              <DialogContentText sx={{ fontSize: "0.875rem" }}>
                {people.length} {people.length === 1 ? "person reports" : "people report"} to {name}: {names}.
              </DialogContentText>
              <PersonEmailField
                label="Who approves them from now on"
                value={newApprover}
                onChange={setNewApprover}
                disabled={removing}
                localPeople={rows
                  .filter((row) => row.personEmail && row.isActive && row.id !== person?.id)
                  .map((row) => ({
                    email: row.personEmail,
                    name: row.personName,
                    department: row.department,
                    position: row.position,
                  }))}
                helperText={handover?.successor
                  ? `${handover.successor.name} is above ${name}. Change this if it should be somebody else.`
                  : `Nobody active and confirmed is above ${name}, so choose who takes over.`}
              />
              {problem
                ? <Alert severity="warning">{problem}</Alert>
                : (
                  <Alert severity="info">
                    Their new requests will go to {chosenName}.
                    {takesOver && ` ${chosenName} will be at the top of the line, with no approver of their own.`}
                    {" "}Requests already waiting on {name} do not move by themselves.
                  </Alert>
                )}
            </>
          )}
          <DialogContentText sx={{ fontSize: "0.8125rem" }}>
            For somebody who has left, you can switch them off instead. Their record is kept, and requests pass
            to whoever is above them.
          </DialogContentText>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, py: 2 }}>
        <Button onClick={onClose} disabled={removing}>Cancel</Button>
        <Button
          color="error"
          variant="contained"
          onClick={() => person && onRemove(person, people.length > 0 ? newApprover : "")}
          disabled={removing || !!problem}
        >
          {removing ? "Removing..." : people.length > 0 ? "Move them and remove" : "Remove"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
