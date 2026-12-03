"use client";

import { useMemo, useState } from "react";
import type { DatasetFile } from "@/app/actions/datasets";
import DropdownButton from "@/app/components/DropdownButton";
import { NoticeModal } from "./NoticeModal";
import { MAX_SEL_LENGTH } from "@/app/lib/constants";
import {
  buildTarDownloadUrl,
  canonicalOrder,
  fingerprint,
} from "@/app/lib/tarSelection";
import {
  canExportChecksums,
  createChecksumFileContent,
  downloadTextFile,
} from "@/app/actions/checksums";
import { useFileSystemAccessSupported } from "@/app/components/FileSystemAccessBatchDownloadActions";
import { useFSABatchDownload } from "./FileSystemAccessBatchDownloadContext";

const MISSING_KEY_REASON =
  "Upload your Crypt4GH public key on the profile page to enable file downloads.";

export function DownloadOptionsMenu({
  files,
  selectedFileIds,
  datasetId,
  canDownload = true,
}: {
  files: DatasetFile[];
  selectedFileIds: Set<string>;
  datasetId: string;
  canDownload?: boolean;
}) {
  const [notice, setNotice] = useState<{ message: string } | null>(null);

  const selectedFiles = useMemo(
    () => files.filter((file) => selectedFileIds.has(file.fileId)),
    [files, selectedFileIds],
  );

  const supportsFileSystemAccess = useFileSystemAccessSupported();
  const fsaDownload = useFSABatchDownload();
  const currentDownload =
    "currentDownload" in fsaDownload ? fsaDownload.currentDownload : null;

  const selectedCount = selectedFiles.length;

  // The TAR URL carries a mask over the canonical file order, not file IDs (#124).
  const { ordered, v } = useMemo(() => {
    const ordered = canonicalOrder(files);
    return { ordered, v: fingerprint(ordered) };
  }, [files]);
  const tarUrl = useMemo(
    () => buildTarDownloadUrl(datasetId, ordered, selectedFileIds, v),
    [datasetId, ordered, selectedFileIds, v],
  );
  const tarUrlTooLong = tarUrl !== null && tarUrl.length > MAX_SEL_LENGTH;

  const downloadItem = supportsFileSystemAccess
    ? {
        label: "Download selected files to folder",
        onClick:
          "startDownload" in fsaDownload
            ? () => {
                fsaDownload.startDownload(selectedFiles);
              }
            : () => {},
        disabled: !canDownload || selectedCount === 0 || !!currentDownload,
        disabledReason: !canDownload ? MISSING_KEY_REASON : undefined,
      }
    : {
        label: "Download selected as TAR",
        onClick: () => tarUrl && startTarDownload(tarUrl),
        disabled: !canDownload || tarUrl === null || tarUrlTooLong,
        disabledReason: !canDownload
          ? MISSING_KEY_REASON
          : tarUrlTooLong
            ? "Selection too scattered for a dataset this large: select fewer, contiguous ranges or a folder."
            : undefined,
      };

  function handleChecksumExport(checksumType: string) {
    try {
      const content = createChecksumFileContent(selectedFiles, checksumType);
      downloadTextFile(content, `${datasetId}-selected-files.${checksumType}`);
    } catch (error) {
      setNotice({
        message:
          error instanceof Error
            ? error.message
            : "Could not export checksums.",
      });
    }
  }

  function startTarDownload(href: string) {
    const link = document.createElement("a");
    link.href = href;
    link.download = "";
    link.click();
  }

  return (
    <>
      <DropdownButton
        label="Download options"
        items={[
          downloadItem,
          {
            label: "Download SHA256 checksums",
            onClick: () => handleChecksumExport("sha256"),
            disabled: !canExportChecksums(selectedFiles, "sha256"),
          },
          {
            label: "Download md5 checksums",
            onClick: () => handleChecksumExport("md5"),
            disabled: !canExportChecksums(selectedFiles, "md5"),
          },
        ]}
      />
      <NoticeModal notice={notice} />
    </>
  );
}
