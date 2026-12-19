const { extractText } = require("./extraction.service");
const { chunkText } = require("./chunking.service");
const { embedBatchForStorage } = require("./embedding.service");
const vectorStore = require("./vectorStore.service");
const knowledgeFileStorage = require("./knowledgeFileStorage.service");

function workspaceDocumentError(status) {
  const errors = {
    denied: [403, "Workspace edit access is unavailable."],
    conflict: [409, "This document changed while you were editing. Reopen it before saving."],
    not_found: [404, "Document not found for this workspace."],
    upload_expired: [409, "The document upload expired. Upload it again."]
  };
  const [statusCode, message] = errors[status] ?? [503, "Workspace document could not be updated."];
  return Object.assign(new Error(message), { statusCode });
}

async function removeWorkspaceKnowledgeDocument({ brandId, documentId, actorId }) {
  const result = await vectorStore.mutateWorkspaceKnowledgeDocument({
    actorId, brandId, action: "delete", previousId: documentId
  });
  if (result?.status !== "ok") throw workspaceDocumentError(result?.status);
  return result;
}

async function ingestKnowledgeDocument(uploadMetadata, { actorId, previousId } = {}) {
  const extracted = await extractText(uploadMetadata);
  const chunks = chunkText(extracted.text, uploadMetadata);

  if (!chunks.length) {
    const error = new Error("No readable text was found in this document.");
    error.statusCode = 400;
    throw error;
  }

  const embeddingValues = await embedBatchForStorage(chunks.map((chunk) => chunk.text));
  const embeddedChunks = chunks.map((chunk, index) => ({ ...chunk, embedding: embeddingValues[index] }));
  if (actorId) {
    const reserved = await vectorStore.reserveWorkspaceKnowledgeFile({ ...uploadMetadata, actorId });
    if (reserved !== true) throw workspaceDocumentError("denied");
  }
  const storage = await knowledgeFileStorage.uploadDocument(uploadMetadata);
  const document = {
    brandId: uploadMetadata.brandId,
    documentId: uploadMetadata.documentId,
    title: uploadMetadata.title,
    sourceName: uploadMetadata.sourceName,
    storedFileName: uploadMetadata.storedFileName,
    mimeType: uploadMetadata.mimeType,
    extension: uploadMetadata.extension,
    sizeBytes: uploadMetadata.sizeBytes,
    uploadedAt: uploadMetadata.uploadedAt,
    chunkCount: embeddedChunks.length,
    extraction: {
      pages: extracted.pages || null,
      warnings: extracted.warnings || [],
      storage
    }
  };

  if (actorId) {
    // The durable reservation owns rejected and uncertain uploads. A lost
    // response must never trigger deletion of a successfully published file.
    const result = await vectorStore.mutateWorkspaceKnowledgeDocument({
      actorId, brandId: document.brandId, action: "publish", previousId, document, chunks: embeddedChunks
    });
    if (result?.status !== "ok") throw workspaceDocumentError(result?.status);
    return { document, chunkCount: embeddedChunks.length };
  }

  try {
    return await vectorStore.upsertDocument({
      document,
      chunks: embeddedChunks
    });
  } catch (error) {
    const cleanupResults = await Promise.allSettled([
      vectorStore.deleteDocumentRecords({
        brandId: uploadMetadata.brandId,
        documentId: uploadMetadata.documentId
      }),
      knowledgeFileStorage.deleteDocument({
        brandId: uploadMetadata.brandId,
        storedFileName: uploadMetadata.storedFileName
      })
    ]);

    const cleanupFailures = cleanupResults
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);

    if (cleanupFailures.length) {
      error.cleanupFailures = cleanupFailures;
      console.error(
        "[knowledge] Failed to fully roll back document ingestion:",
        cleanupFailures.map((cleanupError) => cleanupError.message).join("; ")
      );
    }

    throw error;
  }
}

module.exports = { ingestKnowledgeDocument, removeWorkspaceKnowledgeDocument };
