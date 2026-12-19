import { useEffect, useMemo, useRef, useState } from "react";
import { httpsCallable } from "firebase/functions";
import { countCollection } from "../services/firestore";
import { getDownloadURL, ref, uploadBytesResumable } from "firebase/storage";
import { Upload } from "lucide-react";
import { BodyMedium, Caption, Muted } from "../config/typography";
import { AgenciesDropdown } from "./AgenciesDropdown";
import { Button, DialogContent, DialogRoot, DialogTitle } from "./ui";
import { useAuth } from "../context/AuthProvider";
import { useToast } from "../context/ToastProvider";
import { toast_mapper, ToastType } from "../config/toast";
import { functions, storage } from "../services/firebase";
import { useFileStaffStore } from "../stores/fileStaffStore";
import { useAppStore } from "../stores/appStore";
import {
  hasAgencyRefColumn,
  hasClientRefColumn,
} from "../utils/keyHeaderNormalisation";
import { FileCleaner } from "../utils/cleanFile";
import { parseImportFile } from "../utils/fileUpload/parseImportFile";
import { inferAgencyFromFileName } from "../utils/fileUpload/inferAgency";
import { useAgencies } from "../hooks/useAgencies";
import { useRestrictedAccount } from "../hooks/useRestrictedAccount";

const ALGOLIA_INDEX_PREFIX = import.meta.env.VITE_ALGOLIA_INDEX_PREFIX ?? "";
const DEV_FILE_SIZE_LIMIT = 102400;
const MAX_STAFF_RECORDS = 500;
const MAX_CLIENT_RECORDS = 100;

type CsvRow = Record<string, string>;

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.split(",")[1]);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

interface AddModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cloudFunction: string;
  storagePath: string;
  itemLabel: string;
  itemLabelPlural: string;
  csvType?: string;
  duplicateKey: string;
  onSuccess?: (importId?: string) => Promise<void>;
  clients?: { id: string; name: string }[];
  confirmText?: (additions: number) => string;
  initialFile?: File | null;
}

export const AddModal = ({
  open,
  onOpenChange,
  cloudFunction,
  storagePath,
  itemLabel,
  itemLabelPlural,
  csvType,
  onSuccess,
  confirmText,
  initialFile,
}: AddModalProps) => {
  const { appUser } = useAuth();
  const { toast } = useToast();
  const { isRestricted, showRestricted } = useRestrictedAccount();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [csvData, setCsvData] = useState<{
    headers: string[];
    rows: CsvRow[];
    fileName: string;
    rawFile: File;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const loadingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [selectedAgencyId, setSelectedAgencyId] = useState("");
  const [selectedAgencyName, setSelectedAgencyName] = useState("");
  const { agencies, loading: agenciesLoading } = useAgencies({
    enabled: csvType === "staff",
  });

  const agencyFileName = csvData?.fileName;
  const agencyInference =
    csvType === "staff" && agencyFileName && !agenciesLoading
      ? inferAgencyFromFileName(agencyFileName, agencies)
      : null;

  const inferredAgency =
    agencyInference?.status === "matched" ? agencyInference.agency : null;
  const activeAgencyId = selectedAgencyId || inferredAgency?.id || "";
  const activeAgencyName = selectedAgencyId
    ? selectedAgencyName
    : (inferredAgency?.name ?? "");
  const agencyHint = selectedAgencyId
    ? null
    : (agencyInference?.status ?? null);

  const resetAgencySelection = () => {
    setSelectedAgencyId("");
    setSelectedAgencyName("");
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    if (
      !file.name.toLowerCase().endsWith(".csv") &&
      !file.name.toLowerCase().endsWith(".xlsx")
    ) {
      toast(toast_mapper[ToastType.INVALID_FILE]);
      return;
    }
    if (
      ALGOLIA_INDEX_PREFIX === "dev_" &&
      file.size > DEV_FILE_SIZE_LIMIT &&
      csvType !== "timesheet"
    ) {
      toast(toast_mapper[ToastType.FILE_TOO_LARGE]);
      return;
    }

    let headers: string[];
    let rows: CsvRow[];

    try {
      if (csvType === "staff") {
        const cleaned = await new FileCleaner().cleanFile(file);
        if (!cleaned.hasHeaders) {
          toast(toast_mapper[ToastType.NO_COLUMN_HEADERS]);
          return;
        }
        if (!cleaned.found.ref) {
          toast(toast_mapper[ToastType.NO_REF_FOUND]);
          return;
        }
        if (!cleaned.found.forename) {
          toast(toast_mapper[ToastType.NO_FORENAME_FOUND]);
          return;
        }
        if (!cleaned.found.surname) {
          toast(toast_mapper[ToastType.NO_SURNAME_FOUND]);
          return;
        }
        if (!cleaned.found.email) {
          toast(toast_mapper[ToastType.NO_EMAIL_FOUND]);
          return;
        }
        headers = cleaned.headers;
        rows = cleaned.rows;
      } else {
        const parsed = await parseImportFile(file);
        headers = parsed.headers;
        rows = parsed.rows;
        if (!parsed.headers.length) {
          toast(toast_mapper[ToastType.EMPTY_CSV]);
          return;
        }
        if (!parsed.rows.length) {
          toast(toast_mapper[ToastType.EMPTY_CSV_DATA]);
          return;
        }

        if (csvType === "agency") {
          if (!hasAgencyRefColumn(parsed.headers)) {
            toast(toast_mapper[ToastType.INVALID_AGENCY_FILE]);
            return;
          }
        }
        if (csvType === "client") {
          if (!hasClientRefColumn(parsed.headers)) {
            toast(toast_mapper[ToastType.INVALID_CLIENT_FILE]);
            return;
          }
        }
      }
    } catch {
      toast(toast_mapper[ToastType.INVALID_FILE]);
      return;
    }

    setCsvData({ headers, rows, fileName: file.name, rawFile: file });
  };

  const fileProcessedRef = useRef(false);
  const handleFileRef = useRef<(file: File) => void | Promise<void>>(() => {});

  useEffect(() => {
    handleFileRef.current = handleFile;
  });

  useEffect(() => {
    if (open && initialFile && !fileProcessedRef.current) {
      fileProcessedRef.current = true;
      handleFileRef.current(initialFile);
    }
    if (!open) {
      fileProcessedRef.current = false;
    }
  }, [open, initialFile]);

  useEffect(() => {
    return () => {
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current);
        loadingTimerRef.current = null;
      }
    };
  }, [loading, toast]);

  const onUpload = async () => {
    if (isRestricted) {
      showRestricted("upload");
      return;
    }
    if (!csvData || !appUser) return;
    if (csvType === "staff" && !activeAgencyId) return;
    setLoading(true);
    setUploadProgress(0);
    setProcessing(false);
    try {
      if (csvType === "timesheet") {
        setUploadProgress(50);
        const base64 = await fileToBase64(csvData.rawFile);
        setUploadProgress(80);
        const fn = httpsCallable(functions, "recordTimesheetUpload");
        await fn({
          fileBase64: base64,
          fileName: csvData.fileName,
          clientId: appUser.agencyId ?? "",
          contentType: csvData.rawFile.type,
        });
        setUploadProgress(100);

        toast(toast_mapper[ToastType.TIMESHEET_UPLOADED]);
        setUploadProgress(0);
        setCsvData(null);
        resetAgencySelection();
        onOpenChange(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }
      if (ALGOLIA_INDEX_PREFIX === "dev_") {
        const collectionName =
          csvType === "staff"
            ? "staff"
            : csvType === "agency"
              ? "agencies"
              : "clients";
        const maxRecords =
          csvType === "staff" ? MAX_STAFF_RECORDS : MAX_CLIENT_RECORDS;
        const label =
          csvType === "staff"
            ? "staff"
            : csvType === "agency"
              ? "agencies"
              : "clients";
        const existingCount = await countCollection(collectionName);
        if (existingCount + csvData.rows.length > maxRecords) {
          toast(
            toast_mapper[ToastType.TOO_MANY_RECORDS](
              existingCount,
              csvData.rows.length,
              maxRecords,
              label,
            ),
          );
          return;
        }
      }

      const path = `${storagePath}/${Date.now()}-${csvData.fileName}`;
      const storageRef = ref(storage, path);
      const task = uploadBytesResumable(storageRef, csvData.rawFile);
      task.on("state_changed", (snapshot) => {
        const raw = Math.round(
          (snapshot.bytesTransferred / snapshot.totalBytes) * 100,
        );
        setUploadProgress(Math.min(raw, 90));
      });
      await task;
      setProcessing(true);
      const fileUrl = await getDownloadURL(storageRef);

      const recordsToSend = csvData.rows.map((row) => {
        const cleaned: Record<string, string> = {};
        for (const [key, value] of Object.entries(row)) {
          if (key !== "") cleaned[key] = value;
        }
        return cleaned;
      });

      const callable = httpsCallable(functions, cloudFunction);
      const result = await callable({
        records: recordsToSend,
        totalRecords: csvData.rows.length,
        fileName: csvData.fileName,
        fileUrl,
        ...(activeAgencyId
          ? {
              assignedToId: activeAgencyId,
              assignedToName: activeAgencyName,
            }
          : {}),
      });
      setProcessing(false);

      const data = result.data as {
        added: number;
        duplicates: number;
        importId?: string;
        emails: string[];
      };

      if (data.importId && recordsToSend.length > 0) {
        useFileStaffStore.getState().setFileStaff(data.importId, {
          importId: data.importId,
          fileName: csvData.fileName,
          recordCount: recordsToSend.length,
          staff: recordsToSend,
        });
        useAppStore.getState().addImportEntry(csvType, {
          id: data.importId,
          fileName: csvData.fileName,
          fileUrl,
          recordCount: data.added,
          importedByUid: appUser.uid,
          importedByEmail: appUser.email,
          importedAt: new Date(),
          type: csvType,
        });
      }

      if (data.added === 0 && data.duplicates > 0) {
        toast(toast_mapper[ToastType.IMPORT_ALL_DUPLICATES](data.duplicates));
        setUploadProgress(0);
        setCsvData(null);
        resetAgencySelection();
        onOpenChange(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
        return;
      }

      toast(
        toast_mapper[ToastType.IMPORT_SUCCESS](
          data.added,
          itemLabel,
          itemLabelPlural,
          data.duplicates,
        ),
      );
      setUploadProgress(0);
      setCsvData(null);
      resetAgencySelection();
      onOpenChange(false);
      if (fileInputRef.current) fileInputRef.current.value = "";

      try {
        await onSuccess?.(data.importId);
      } catch {
        // onSuccess failure shouldn't block email sending
      }

      if (Array.isArray(data.emails) && data.emails.length > 0) {
        const emailCallable = httpsCallable(functions, "sendImportEmails");
        await emailCallable({
          emails: data.emails,
          type:
            csvType === "staff"
              ? "worker"
              : csvType === "agency"
                ? "agency"
                : "client",
        });
      }
    } catch (error: unknown) {
      const code = (error as { code?: string })?.code;
      if (
        csvType === "timesheet" &&
        (code === "already-exists" || code === "functions/already-exists")
      ) {
        toast(
          toast_mapper[ToastType.DUPLICATE_TIMESHEET](csvData?.fileName ?? ""),
        );
      } else {
        const message =
          typeof error === "object" &&
          error !== null &&
          "message" in error &&
          typeof (error as { message?: string }).message === "string"
            ? (error as { message: string }).message
            : "Upload failed. Please try again.";
        toast(toast_mapper[ToastType.UPLOAD_FAILED](message));
      }
    } finally {
      setLoading(false);
      setProcessing(false);
    }
  };

  const csvDupInfo = useMemo(() => {
    if (!csvData) return { total: 0 };
    return { total: csvData.rows.length };
  }, [csvData]);

  return (
    <>
      <DialogRoot
        open={open}
        onOpenChange={(o) => {
          if (o !== false || !loading) onOpenChange(o);
        }}
      >
        <DialogContent
          closeDisabled={loading}
          onClose={() => {
            if (loading) return;
            onOpenChange(false);
            setCsvData(null);
            setUploadProgress(0);
            resetAgencySelection();
            if (fileInputRef.current) fileInputRef.current.value = "";
          }}
          className={`max-w-none flex flex-col overflow-hidden ${
            csvData
              ? "max-sm:w-[90vw] max-sm:h-[80vh] sm:w-[80vw] sm:h-[60vh]"
              : "max-sm:w-[95vw] sm:max-w-lg"
          }`}
        >
          <DialogTitle className="text-base sm:text-lg font-bold">
            {csvType === "timesheet" ? "Timesheet Upload" : "Bulk Upload"}
          </DialogTitle>

          {!csvData ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                handleFile(e.dataTransfer.files[0]);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`mt-4 flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed p-6 transition ${
                dragOver
                  ? "border-[var(--primary)] bg-[color:rgba(0,95,87,0.06)]"
                  : "border-[var(--border)] hover:border-[var(--primary)] hover:bg-[color:rgba(0,95,87,0.04)]"
              }`}
            >
              <Upload className="h-6 w-6 text-[var(--muted-foreground)]" />
              <BodyMedium>Drop your CSV here or click to browse</BodyMedium>
              <Caption>Only .csv files are accepted</Caption>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.xlsx"
                className="hidden"
                onChange={(e) => handleFile(e.target.files?.[0])}
              />
            </div>
          ) : null}

          {csvData ? (
            <div className="mt-4 flex flex-1 min-h-0 flex-col">
              <div className="flex items-center justify-between gap-3">
                <Muted as="span">
                  {csvDupInfo.total}{" "}
                  {csvType === "timesheet" ? "records" : itemLabelPlural}
                </Muted>
                <div className="min-w-0 text-right">
                  <h3 className="truncate text-base font-bold">
                    {csvData.fileName}
                  </h3>
                  {csvType === "staff" && agencyHint ? (
                    <Caption>
                      {agencyHint === "none"
                        ? "No agency matched from filename"
                        : agencyHint === "ambiguous"
                          ? "Multiple agencies matched from filename"
                          : `Auto-assigned: ${activeAgencyName}`}
                    </Caption>
                  ) : null}
                </div>
              </div>

              <div className="mt-2 flex-1 min-h-0 overflow-auto rounded-xl border border-[var(--border)]">
                <table className="min-w-full text-left text-xs sm:text-sm">
                  <thead>
                    <tr className="border-b border-[var(--border)] bg-[color:rgba(0,95,87,0.06)]">
                      {csvData.headers.map((h) => (
                        <th
                          key={h}
                          className="px-3 py-2 font-medium text-[var(--foreground)]"
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {csvData.rows.map((row, i) => (
                      <tr
                        key={i}
                        className="border-b border-[var(--border)] last:border-0"
                      >
                        {csvData.headers.map((h) => (
                          <td
                            key={h}
                            className="px-3 py-2 text-[var(--muted-foreground)]"
                          >
                            {row[h]}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {loading && uploadProgress > 0 ? (
                <div className="mt-3">
                  <div className="h-2 w-full rounded-full bg-[color:rgba(0,95,87,0.15)]">
                    <div
                      className="h-2 rounded-full bg-[var(--primary)] transition-all"
                      style={{ width: `${uploadProgress}%` }}
                    />
                  </div>
                  <Caption className="mt-1">
                    {processing
                      ? "Processing..."
                      : `Uploading... ${uploadProgress}%`}
                  </Caption>
                </div>
              ) : null}

              <div className="mt-4 flex items-center justify-end gap-2">
                <div className="flex items-center gap-2">
                  {csvType === "staff" && (
                    <>
                      <BodyMedium>Auto Assign</BodyMedium>
                      <AgenciesDropdown
                        value={activeAgencyId}
                        onChange={(value, name) => {
                          setSelectedAgencyId(value);
                          setSelectedAgencyName(name);
                        }}
                        agencies={agencies}
                        loading={agenciesLoading}
                        disabled={loading}
                        className="h-9 w-48 rounded-lg border border-[var(--border)] bg-[var(--input-bg)] px-2 text-xs sm:text-sm text-[var(--foreground)] outline-none transition focus:border-[var(--primary)]"
                        placeholder="Select an agency..."
                      />
                    </>
                  )}
                  <Button
                    type="button"
                    disabled={
                      loading || (csvType === "staff" && !activeAgencyId)
                    }
                    onClick={() => void onUpload()}
                  >
                    {loading ? (
                      <span className="inline-flex items-center gap-2">
                        <span className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                        Importing...
                      </span>
                    ) : csvType === "timesheet" ? (
                      "Upload Timesheet"
                    ) : confirmText ? (
                      confirmText(csvDupInfo.total)
                    ) : (
                      `Import ${csvDupInfo.total} record(s)`
                    )}
                  </Button>
                </div>
              </div>
            </div>
          ) : null}
        </DialogContent>
      </DialogRoot>
    </>
  );
};
