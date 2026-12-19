import { type ElementType, useCallback, useEffect, useState } from "react";
import {
  Building2,
  Clock,
  FolderOpen,
  Receipt,
  ScrollText,
  Users,
} from "lucide-react";
import { AddModal } from "../components/AddModal";
import { PageTitle } from "../components/PageTitle";
import { AgenciesDropdown } from "../components/AgenciesDropdown";
import { FileDrop } from "../components/FileDrop";
import {
  MultipleFileUploadModal,
  PreviewModal,
  type SummaryItem,
} from "../components/modals";
import { useAuth } from "../context/AuthProvider";
import { useToast } from "../context/ToastProvider";
import { callBulkUploadPayslips } from "../services/payslipService";
import {
  callImportStaffCsv,
  uploadCsvToStorage,
} from "../services/staffUploadService";
import { editFileName } from "../utils/fileUpload/editFileName";
import { checkDuplicatePayslip } from "../utils/payslipDuplicateCheck";
import { db, functions } from "../services/firebase";
import { httpsCallable } from "firebase/functions";
import { collection, query, where, getDocs } from "firebase/firestore";
import type { PayslipFile, StaffCsvRow } from "../types/domain";
import { toast_mapper, ToastType } from "../config/toast";
import {
  hasAgencyRefColumn,
  hasClientRefColumn,
} from "../utils/keyHeaderNormalisation";
import { readPayslipFile } from "../utils/readPayslipFile";
import { extractPdfFilesFromZip } from "../utils/extractPayslipsFromZip";
import { getColumns, staffColumns } from "../utils/fileUpload/columns";
import { matchStaffRow } from "../utils/fileUpload/staffMatch";
import { inferAgencyFromFileName } from "../utils/fileUpload/inferAgency";
import { FileCleaner, type CleanedFile } from "../utils/cleanFile";
import { useAgencies } from "../hooks/useAgencies";
import * as XLSX from "xlsx";
import { useRestrictedAccount } from "../hooks/useRestrictedAccount";

const ALGOLIA_INDEX_PREFIX = import.meta.env.VITE_ALGOLIA_INDEX_PREFIX ?? "";
const FILE_SIZE_LIMIT = 209715200;
const MAX_FILE_SIZE = 2 * 1024 * 1024;
const PAYSLIP_PROGRESS_TOAST_ID = "payslip-upload-progress";

function parseCsvHeaders(text: string): string[] {
  const firstLine = text.trim().split("\n")[0];
  if (!firstLine) return [];
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const char = firstLine[i];
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

async function readXlsxHeaders(file: File): Promise<string[]> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: "array" });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) return [];
  const firstRow = XLSX.utils
    .sheet_to_json<
      Array<string | number | boolean | null | undefined>
    >(sheet, { header: 1, blankrows: false })
    .flatMap((r) => (Array.isArray(r) ? r : []))[0];
  if (!Array.isArray(firstRow)) return [];
  return firstRow.map((c) =>
    c === null || c === undefined ? "" : String(c).trim(),
  );
}

interface UploadType {
  id: string;
  icon: ElementType;
  title: string;
  description: string;
  color: string;
  acceptedFiles?: string;
  fileLimit?: string;
  multiple?: boolean;
}

const SUPER_TYPES: UploadType[] = [
  {
    id: "staff",
    icon: Users,
    title: "Staff",
    description: "Bulk import your staff",
    color: "#4A90D9",
    acceptedFiles: ".csv,.xlsx",
    fileLimit: "Max 2MB",
  },
  {
    id: "agencies",
    icon: Building2,
    title: "Agencies",
    description: "Bulk import agencies",
    color: "#34A853",
    acceptedFiles: ".csv,.xlsx",
    fileLimit: "Max 2MB",
  },
  {
    id: "clients",
    icon: Building2,
    title: "Clients",
    description: "Bulk import clients",
    color: "#9C27B0",
    acceptedFiles: ".csv,.xlsx",
    fileLimit: "Max 2MB",
  },
  {
    id: "documents",
    icon: FolderOpen,
    title: "Documents",
    description: "Upload a staff document",
    color: "#FB8C00",
    acceptedFiles: ".pdf,.docx",
    fileLimit: "Max 2MB",
  },
  {
    id: "invoices",
    icon: Receipt,
    title: "Invoices",
    description: "Upload an invoice for your client.",
    color: "#7C3AED",
    acceptedFiles: ".pdf,.docx",
    fileLimit: "Max 2MB",
  },
  {
    id: "payslips",
    icon: ScrollText,
    title: "Payslips",
    description: "Upload payslips as PDFs or a .zip",
    color: "#E65100",
    acceptedFiles: ".pdf,.zip",
    fileLimit: "Max 2MB each",
    multiple: true,
  },
];

const ADMIN_TYPES: UploadType[] = [];

const CLIENT_TYPES: UploadType[] = [
  {
    id: "timesheets",
    icon: Clock,
    title: "Timesheets",
    description: "Upload your timesheet",
    color: "#005F57",
    acceptedFiles: ".csv,.xlsx",
    fileLimit: "Max 2MB",
  },
];

export const Upload = () => {
  useEffect(() => {
    document.title = "Upload";
  }, []);

  const { appUser } = useAuth();
  const { toast, dismissToast } = useToast();
  const { isRestricted, showRestricted } = useRestrictedAccount();
  const isSuper = appUser?.role === "super";
  const isAdmin = appUser?.role === "admin";
  const types = isSuper ? SUPER_TYPES : isAdmin ? ADMIN_TYPES : CLIENT_TYPES;

  const [showAddModal, setShowAddModal] = useState(false);
  const [addModalFile, setAddModalFile] = useState<File | null>(null);
  const [addModalCsvType, setAddModalCsvType] = useState<
    "staff" | "agency" | "client" | "timesheet"
  >("staff");

  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [previewMode, setPreviewMode] = useState<
    "invoice" | "contract" | "payslip" | "document"
  >("invoice");
  const [showPreviewModal, setShowPreviewModal] = useState(false);

  const [payslipFiles, setPayslipFiles] = useState<PayslipFile[]>([]);
  const [showPayslipModal, setShowPayslipModal] = useState(false);
  const [uploadingPayslips, setUploadingPayslips] = useState(false);

  const [staffFile, setStaffFile] = useState<CleanedFile | null>(null);
  const [staffRows, setStaffRows] = useState<StaffCsvRow[]>([]);
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [uploadingStaff, setUploadingStaff] = useState(false);
  const [staffAssignedToId, setStaffAssignedToId] = useState("");
  const [staffAssignedToName, setStaffAssignedToName] = useState("");
  const { agencies: staffAgencies, loading: staffAgenciesLoading } =
    useAgencies();

  const staffAgencyInference =
    staffFile?.fileName && !staffAgenciesLoading
      ? inferAgencyFromFileName(staffFile.fileName, staffAgencies)
      : null;

  const inferredStaffAgency =
    staffAgencyInference?.status === "matched"
      ? staffAgencyInference.agency
      : null;
  const staffAgencyHint = staffAssignedToId
    ? null
    : (staffAgencyInference?.status ?? null);
  const activeStaffAssignedToId =
    staffAssignedToId || inferredStaffAgency?.id || "";
  const activeStaffAssignedToName = staffAssignedToId
    ? staffAssignedToName
    : (inferredStaffAgency?.name ?? "");

  const handlePayslips = useCallback(
    async (files: File[]) => {
      // Expand any .zip archives into their contained PDFs first, so the rest
      // of the flow behaves exactly as if those files were selected directly.
      const expanded: File[] = [];
      for (const file of files) {
        if (file.name.toLowerCase().endsWith(".zip")) {
          try {
            const extracted = await extractPdfFilesFromZip(file);
            if (extracted.length === 0) {
              toast({
                title: "No payslips found",
                description: `${file.name} does not contain any PDF files.`,
                variant: "error",
              });
              continue;
            }
            expanded.push(...extracted);
          } catch {
            toast({
              title: "Invalid zip file",
              description: `${file.name} could not be read.`,
              variant: "error",
            });
          }
        } else {
          expanded.push(file);
        }
      }

      if (expanded.length === 0) return;

      if (expanded.length === 1) {
        const file = expanded[0];
        if (file.size > MAX_FILE_SIZE) {
          toast({
            title: "File too large",
            description: "Payslip must be 2MB or less.",
            variant: "error",
          });
          return;
        }
        setPreviewFile(file);
        setPreviewMode("payslip");
        setShowPreviewModal(true);
        return;
      }

      const results = await Promise.all(
        expanded.map((f) => readPayslipFile(f)),
      );

      const fetchExistingNames = async (
        workerRef: string,
      ): Promise<string[]> => {
        const snapshot = await getDocs(
          query(
            collection(db, "payslips"),
            where("userId", "==", workerRef.toUpperCase()),
          ),
        );
        return snapshot.docs.map(
          (doc) => (doc.data() as { fileName?: string }).fileName ?? "",
        );
      };

      const checkItems = results
        .filter((r) => r.workerRef)
        .map((r) => ({
          workerRef: r.workerRef,
          displayName: editFileName(r.file.name),
        }));

      const checked = await checkDuplicatePayslip(
        checkItems,
        fetchExistingNames,
      );

      const merged = results.map((r) => ({
        ...r,
        isDuplicate: checked.some(
          (c) =>
            c.workerRef === r.workerRef &&
            c.displayName === editFileName(r.file.name) &&
            c.isDuplicate,
        ),
      }));

      setPayslipFiles(merged);
      setShowPayslipModal(true);
    },
    [toast],
  );

  const handleStaffFile = useCallback(
    async (file: File) => {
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

      setStaffAssignedToId("");
      setStaffAssignedToName("");

      const matchedRows: StaffCsvRow[] = await Promise.all(
        cleaned.rows.map(async (row) => {
          const match = await matchStaffRow(
            row["ref"] ?? "",
            row["forename"] ?? "",
            row["surname"] ?? "",
          );
          return {
            ref: row["ref"] ?? "",
            forename: row["forename"] ?? "",
            surname: row["surname"] ?? "",
            email: row["email"] ?? "",
            status: match.status,
            existingName: match.existingName,
            existingEmail: match.existingEmail,
            data: row,
          };
        }),
      );

      setStaffFile(cleaned);
      setStaffRows(matchedRows);
      setShowStaffModal(true);
    },
    [toast],
  );

  const handlePayslipUpload = async () => {
    if (isRestricted) {
      showRestricted("upload");
      return;
    }
    if (uploadingPayslips) return;

    const eligible = payslipFiles.filter(
      (f) => !f.error && !f.isDuplicate && f.status !== "missing" && f.base64,
    );
    if (eligible.length === 0) return;

    setUploadingPayslips(true);

    const entries = eligible.map((f) => ({
      fileBase64: f.base64,
      fileName: editFileName(f.file.name),
      userId: f.workerRef.toUpperCase(),
      agencyId: f.agencyId ?? "",
    }));

    try {
      const { results } = await callBulkUploadPayslips(
        entries,
        (progress) => {
          toast({
            ...toast_mapper[ToastType.PAYSLIP_UPLOAD_PROGRESS](
              progress.currentBatch,
              progress.completedBatches,
              progress.totalBatches,
              progress.uploaded,
              progress.total,
            ),
            id: PAYSLIP_PROGRESS_TOAST_ID,
          });
        },
      );

      dismissToast(PAYSLIP_PROGRESS_TOAST_ID);
      setShowPayslipModal(false);
      setPayslipFiles([]);

      const succeeded = results.filter((r) => r.success).length;
      const duplicates = results.filter((r) => r.duplicate).length;
      const failed = results.length - succeeded - duplicates;
      const processed = succeeded + failed;

      if (processed > 0) {
        if (failed === 0) {
          toast(
            toast_mapper[ToastType.PAYSLIP_UPLOAD_COMPLETE](
              succeeded,
              processed,
            ),
          );
        } else {
          toast(
            toast_mapper[ToastType.PAYSLIP_UPLOAD_PARTIAL](
              succeeded,
              processed,
              failed,
            ),
          );
        }
      }

      if (duplicates > 0) {
        toast(
          toast_mapper[ToastType.PAYSLIP_UPLOAD_DUPLICATES_SKIPPED](duplicates),
        );
      }
    } catch {
      dismissToast(PAYSLIP_PROGRESS_TOAST_ID);
      toast(toast_mapper[ToastType.UPLOAD_FAILED]("Bulk upload failed."));
    } finally {
      setUploadingPayslips(false);
    }
  };

  const handleStaffUpload = async () => {
    if (isRestricted) {
      showRestricted("upload");
      return;
    }
    if (!staffFile || !appUser) return;
    if (!activeStaffAssignedToId) return;

    const newRows = staffRows.filter((r) => r.status === "New");
    if (newRows.length === 0) return;

    setUploadingStaff(true);

    toast(toast_mapper[ToastType.STAFF_UPLOAD_START](newRows.length));

    try {
      const { downloadUrl } = await uploadCsvToStorage(
        staffFile.rawFile,
        appUser.agencyId,
      );

      const data = await callImportStaffCsv(
        newRows.map((r) => r.data),
        staffFile.fileName,
        downloadUrl,
        activeStaffAssignedToId || undefined,
        activeStaffAssignedToName || undefined,
      );

      setShowStaffModal(false);
      setStaffRows([]);
      setStaffFile(null);
      setStaffAssignedToId("");
      setStaffAssignedToName("");

      if (data.added === 0 && data.duplicates > 0) {
        toast(toast_mapper[ToastType.IMPORT_ALL_DUPLICATES](data.duplicates));
      } else {
        toast(
          toast_mapper[ToastType.IMPORT_SUCCESS](
            data.added,
            "staff",
            "staff",
            data.duplicates,
          ),
        );
      }

      if (Array.isArray(data.emails) && data.emails.length > 0) {
        const emailCallable = httpsCallable(functions, "sendImportEmails");
        await emailCallable({
          emails: data.emails,
          type: "worker",
        });
      }

      setUploadingStaff(false);
    } catch (error: unknown) {
      const message =
        typeof error === "object" &&
        error !== null &&
        "message" in error &&
        typeof (error as { message?: string }).message === "string"
          ? (error as { message: string }).message
          : "Upload failed. Please try again.";
      toast(toast_mapper[ToastType.UPLOAD_FAILED](message));
      setUploadingStaff(false);
    }
  };

  const handleFileSelect = async (file: File, typeId: string) => {
    if (typeId === "staff" || typeId === "agencies" || typeId === "clients") {
      const typeLabel =
        typeId === "staff"
          ? "Staff"
          : typeId === "agencies"
            ? "Agency"
            : "Client";
      if (file.size > MAX_FILE_SIZE) {
        toast({
          title: "File too large",
          description: `${typeLabel} file must be 2MB or less.`,
          variant: "error",
        });
        return;
      }

      const isXlsx = file.name.toLowerCase().endsWith(".xlsx");
      const headers = isXlsx
        ? await readXlsxHeaders(file)
        : parseCsvHeaders(await file.text());

      if (typeId === "staff") {
        if (
          !file.name.toLowerCase().endsWith(".csv") &&
          !file.name.toLowerCase().endsWith(".xlsx")
        ) {
          toast(toast_mapper[ToastType.INVALID_FILE]);
          return;
        }
        await handleStaffFile(file);
      } else if (typeId === "agencies") {
        if (!hasAgencyRefColumn(headers)) {
          toast({
            title: "Invalid Agency Upload",
            description:
              "No Ref column found. Ensure your CSV has a column like 'Ref' or 'Reference'.",
            variant: "error",
          });
          return;
        }
        setAddModalFile(file);
        setAddModalCsvType("agency");
        setShowAddModal(true);
      } else {
        if (!hasClientRefColumn(headers)) {
          toast({
            title: "Invalid Client Upload",
            description:
              "No Ref column found. Ensure your CSV has a column like 'Ref' or 'Reference'.",
            variant: "error",
          });
          return;
        }
        setAddModalFile(file);
        setAddModalCsvType("client");
        setShowAddModal(true);
      }
    } else if (typeId === "timesheets") {
      if (!file.name.toLowerCase().endsWith(".csv")) {
        toast({
          title: "Invalid file type",
          description: "Please upload a CSV file.",
          variant: "error",
        });
        return;
      }
      if (file.size > MAX_FILE_SIZE) {
        toast({
          title: "File too large",
          description: "Timesheet must be 2MB or less.",
          variant: "error",
        });
        return;
      }
      if (ALGOLIA_INDEX_PREFIX === "dev_" && file.size > FILE_SIZE_LIMIT) {
        toast({
          title: "File too large",
          description: "In preview mode, files are limited to 200MB.",
          variant: "error",
        });
        return;
      }

      setAddModalFile(file);
      setAddModalCsvType("timesheet");
      setShowAddModal(true);
    } else if (typeId === "contracts") {
      if (file.size > MAX_FILE_SIZE) {
        toast({
          title: "File too large",
          description: "Contracts must be 2MB or less.",
          variant: "error",
        });
        return;
      }
      setPreviewFile(file);
      setPreviewMode("contract");
      setShowPreviewModal(true);
    } else if (typeId === "invoices") {
      if (file.size > MAX_FILE_SIZE) {
        toast({
          title: "File too large",
          description: "Invoices must be 2MB or less.",
          variant: "error",
        });
        return;
      }
      setPreviewFile(file);
      setPreviewMode("invoice");
      setShowPreviewModal(true);
    } else if (typeId === "documents") {
      if (file.size > MAX_FILE_SIZE) {
        toast({
          title: "File too large",
          description: "Document must be 2MB or less.",
          variant: "error",
        });
        return;
      }
      setPreviewFile(file);
      setPreviewMode("document");
      setShowPreviewModal(true);
    }
  };

  const matchedCount = payslipFiles.filter(
    (f) => f.status === "matched" && !f.error && !f.isDuplicate,
  ).length;
  const wrongInfoCount = payslipFiles.filter(
    (f) => f.status === "wrong info" && !f.error && !f.isDuplicate,
  ).length;
  const duplicateCount = payslipFiles.filter(
    (f) => f.isDuplicate && !f.error,
  ).length;
  const missingCount = payslipFiles.filter(
    (f) => f.status === "missing" && !f.error,
  ).length;
  const uploadableCount = payslipFiles.filter(
    (f) => !f.error && !f.isDuplicate && f.status !== "missing" && f.base64,
  ).length;

  const payslipSummaryItems: SummaryItem[] = [
    { label: "Matched", count: matchedCount, className: "text-green-600" },
    {
      label: "Wrong Info",
      count: wrongInfoCount,
      className: "text-orange-500",
    },
    ...(duplicateCount > 0
      ? [
          {
            label: "Duplicates",
            count: duplicateCount,
            className: "text-purple-600",
          },
        ]
      : []),
    { label: "Missing", count: missingCount, className: "text-red-600" },
  ];

  const staffNewCount = staffRows.filter((r) => r.status === "New").length;
  const staffDiffInfoCount = staffRows.filter(
    (r) => r.status === "different info",
  ).length;
  const staffDuplicateCount = staffRows.filter(
    (r) => r.status === "duplicate",
  ).length;
  const staffUploadableCount = staffNewCount;

  const staffSummaryItems: SummaryItem[] = [
    { label: "New", count: staffNewCount, className: "text-green-600" },
    ...(staffDiffInfoCount > 0
      ? [
          {
            label: "Different Info",
            count: staffDiffInfoCount,
            className: "text-orange-500",
          },
        ]
      : []),
    ...(staffDuplicateCount > 0
      ? [
          {
            label: "Duplicates",
            count: staffDuplicateCount,
            className: "text-purple-600",
          },
        ]
      : []),
  ];

  return (
    <div className="w-full space-y-4">
      <PageTitle>Upload</PageTitle>

      <div
        className="grid gap-3 px-4"
        style={{ gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}
      >
        {types.map((type) => (
          <div key={type.id} className="mx-auto w-full max-w-[280px]">
            <FileDrop
              icon={type.icon}
              title={type.title}
              description={type.description}
              color={type.color}
              acceptedFiles={type.acceptedFiles}
              fileLimit={type.fileLimit}
              multiple={type.multiple}
              feint={type.id === "timesheets"}
              noScale={type.id === "timesheets"}
              onFileSelect={
                type.multiple
                  ? undefined
                  : (file) => handleFileSelect(file, type.id)
              }
              onFilesSelect={
                type.id === "payslips"
                  ? handlePayslips
                  : type.multiple
                    ? (_files: File[]) => undefined
                    : undefined
              }
            />
          </div>
        ))}
      </div>

      <AddModal
        open={showAddModal}
        onOpenChange={(open) => {
          setShowAddModal(open);
          if (!open) setAddModalFile(null);
        }}
        cloudFunction={
          addModalCsvType === "timesheet"
            ? "recordTimesheetUpload"
            : addModalCsvType === "staff"
              ? "importStaffCsv"
              : addModalCsvType === "agency"
                ? "importAgencyCsv"
                : "importClientCsv"
        }
        storagePath={
          addModalCsvType === "timesheet"
            ? "timesheet_imports"
            : addModalCsvType === "staff"
              ? "staff"
              : addModalCsvType === "agency"
                ? "agencies"
                : "clients"
        }
        itemLabel={
          addModalCsvType === "timesheet"
            ? "timesheet"
            : addModalCsvType === "staff"
              ? "staff"
              : "client"
        }
        itemLabelPlural={
          addModalCsvType === "timesheet"
            ? "timesheets"
            : addModalCsvType === "staff"
              ? "staff"
              : "clients"
        }
        csvType={addModalCsvType}
        duplicateKey={
          addModalCsvType === "timesheet"
            ? "fileName"
            : addModalCsvType === "staff"
              ? "niNumber"
              : "companyName"
        }
        initialFile={addModalFile}
      />

      <PreviewModal
        open={showPreviewModal}
        file={previewFile}
        mode={previewMode}
        onClose={() => {
          setShowPreviewModal(false);
          setPreviewFile(null);
        }}
      />

      <MultipleFileUploadModal
        open={showPayslipModal}
        onOpenChange={setShowPayslipModal}
        title="Upload Payslips"
        itemLabel="Payslip"
        files={payslipFiles}
        columns={getColumns("payslip")}
        summaryItems={payslipSummaryItems}
        uploadableCount={uploadableCount}
        getFileName={(f) => f.file.name}
        isError={(f) => !!(f.error || f.status === "missing")}
        onUpload={handlePayslipUpload}
        displayTotal={payslipFiles.length - duplicateCount}
        loading={uploadingPayslips}
        closeDisabled={false}
      />

      <MultipleFileUploadModal
        open={showStaffModal}
        onOpenChange={setShowStaffModal}
        title="Upload Staff"
        itemLabel="Record"
        files={staffRows}
        columns={staffColumns}
        summaryItems={staffSummaryItems}
        uploadableCount={staffUploadableCount}
        getFileName={(r) => `${r.ref}-${r.forename}-${r.surname}`}
        isError={() => false}
        onUpload={handleStaffUpload}
        loading={uploadingStaff}
        uploadDisabled={!activeStaffAssignedToId}
        fileName={staffFile?.fileName}
        headerNote={
          staffAgencyHint === "none"
            ? "No agency matched from filename"
            : staffAgencyHint === "ambiguous"
              ? "Multiple agencies matched from filename"
              : staffAgencyHint === "matched" && activeStaffAssignedToName
                ? `Auto-assigned: ${activeStaffAssignedToName}`
                : undefined
        }
        footerExtra={
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium sm:text-sm">Auto-assign</span>
            <AgenciesDropdown
              value={activeStaffAssignedToId}
              onChange={(id, name) => {
                setStaffAssignedToId(id);
                setStaffAssignedToName(name);
              }}
              agencies={staffAgencies}
              loading={staffAgenciesLoading}
              disabled={uploadingStaff}
              placeholder="No Assigned Agency"
              className="rounded-lg border border-[var(--border)] bg-[var(--background)] px-2 py-1.5 text-xs sm:text-sm"
            />
          </div>
        }
      />
    </div>
  );
};
