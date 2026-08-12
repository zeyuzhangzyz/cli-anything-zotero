/* Authenticated RPC Bridge for Zotero.
 *
 * The endpoint accepts only versioned JSON operations registered in RPC_OPS.
 * Request content is data: it is never interpreted as program text.
 */

var cliBridgeEndpoint;
var CLI_BRIDGE_TOKEN = "__CLI_ANYTHING_ZOTERO_BRIDGE_TOKEN__";
var CLI_BRIDGE_API_VERSION = 1;
var CLI_BRIDGE_MAX_BODY = 1024 * 1024;
var CLI_BRIDGE_PLAN_TTL_MS = 10 * 60 * 1000;
var CLI_BRIDGE_CACHE_LIMIT = 500;
var cliBridgePlans = new Map();
var cliBridgeMutationCache = new Map();

function _rpcError(code, message, status) {
  var error = new Error(message);
  error.rpcCode = code;
  error.httpStatus = status || 400;
  return error;
}

function _errorMessage(error) {
  if (!error) return "unknown error";
  if (typeof error === "string") return error;
  return String(error.message || error.name || error);
}

function _jsonResponse(status, payload) {
  return [status, "application/json", JSON.stringify(payload)];
}

function _constantTimeEqual(left, right) {
  left = String(left || "");
  right = String(right || "");
  var mismatch = left.length ^ right.length;
  var length = Math.max(left.length, right.length);
  for (var index = 0; index < length; index++) {
    mismatch |= (left.charCodeAt(index % Math.max(1, left.length)) || 0) ^
      (right.charCodeAt(index % Math.max(1, right.length)) || 0);
  }
  return mismatch === 0;
}

function _canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(_canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map(function (key) {
      return JSON.stringify(key) + ":" + _canonical(value[key]);
    }).join(",") + "}";
  }
  return JSON.stringify(value);
}

function _rememberMutation(requestId, fingerprint, response) {
  cliBridgeMutationCache.set(requestId, { fingerprint: fingerprint, response: response });
  while (cliBridgeMutationCache.size > CLI_BRIDGE_CACHE_LIMIT) {
    cliBridgeMutationCache.delete(cliBridgeMutationCache.keys().next().value);
  }
}

function _cleanPlans() {
  var now = Date.now();
  for (var entry of cliBridgePlans.entries()) {
    if (entry[1].expiresAtMs <= now) cliBridgePlans.delete(entry[0]);
  }
}

function _newPlan(kind, descriptor, snapshot, preview) {
  _cleanPlans();
  var planId = Zotero.Utilities.randomString(32);
  var expiresAtMs = Date.now() + CLI_BRIDGE_PLAN_TTL_MS;
  cliBridgePlans.set(planId, {
    kind: kind,
    descriptor: descriptor,
    snapshot: snapshot,
    expiresAtMs: expiresAtMs,
  });
  return {
    planId: planId,
    expiresAt: new Date(expiresAtMs).toISOString(),
    preview: preview,
  };
}

function _takePlan(planId, kind) {
  _cleanPlans();
  var plan = cliBridgePlans.get(planId);
  if (!plan) throw _rpcError("PLAN_NOT_FOUND", "Plan is missing or expired", 409);
  if (plan.kind !== kind) throw _rpcError("PLAN_KIND_MISMATCH", "Plan does not authorize this operation", 409);
  return plan;
}

function _consumePlan(planId) {
  cliBridgePlans.delete(planId);
}

function _validateShape(value, schema, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw _rpcError("INVALID_PARAMS", label + " must be an object");
  }
  for (var key of Object.keys(value)) {
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      throw _rpcError("UNKNOWN_FIELD", "Unknown " + label + " field: " + key);
    }
  }
  for (var schemaEntry of Object.entries(schema)) {
    var name = schemaEntry[0];
    var rule = schemaEntry[1];
    var fieldValue = value[name];
    if ((fieldValue === undefined || fieldValue === null) && rule.required) {
      throw _rpcError("MISSING_FIELD", "Missing " + label + " field: " + name);
    }
    if (fieldValue === undefined || fieldValue === null) continue;
    if (rule.type === "array") {
      if (!Array.isArray(fieldValue)) throw _rpcError("INVALID_FIELD", name + " must be an array");
      if (rule.maxItems && fieldValue.length > rule.maxItems) throw _rpcError("INVALID_FIELD", name + " has too many entries");
      if (rule.items) {
        for (var member of fieldValue) {
          if (typeof member !== rule.items) throw _rpcError("INVALID_FIELD", name + " contains an invalid entry");
        }
      }
    } else if (rule.type === "object") {
      if (!fieldValue || typeof fieldValue !== "object" || Array.isArray(fieldValue)) {
        throw _rpcError("INVALID_FIELD", name + " must be an object");
      }
    } else if (rule.type === "integer") {
      if (!Number.isInteger(fieldValue)) throw _rpcError("INVALID_FIELD", name + " must be an integer");
    } else if (typeof fieldValue !== rule.type) {
      throw _rpcError("INVALID_FIELD", name + " must be a " + rule.type);
    }
    if (rule.maxLength && String(fieldValue).length > rule.maxLength) {
      throw _rpcError("INVALID_FIELD", name + " is too long");
    }
  }
}

function _item(libraryID, itemKey) {
  var item = Zotero.Items.getByLibraryAndKey(libraryID, itemKey);
  if (!item) throw _rpcError("ITEM_NOT_FOUND", "Item not found: " + itemKey, 404);
  return item;
}

function _collection(libraryID, collectionKey) {
  var collection = Zotero.Collections.getByLibraryAndKey(libraryID, collectionKey);
  if (!collection) throw _rpcError("COLLECTION_NOT_FOUND", "Collection not found: " + collectionKey, 404);
  return collection;
}

function _shortTitle(item, length) {
  return String(item.getField("title") || "").substring(0, length || 80);
}

function _summarizeItem(item) {
  var tags = (item.getTags() || []).map(function (tag) {
    return (tag && (tag.tag || tag.name)) || String(tag);
  }).sort();
  var collections = (item.getCollections() || []).map(function (id) {
    var collection = Zotero.Collections.get(id);
    return collection ? { id: collection.id, key: collection.key, name: collection.name } : { id: id };
  }).sort(function (a, b) { return String(a.key || a.id).localeCompare(String(b.key || b.id)); });
  var attachments = (item.getAttachments() || []).map(function (id) {
    var attachment = Zotero.Items.get(id);
    if (!attachment) return { id: id };
    return {
      key: attachment.key,
      title: attachment.getField("title") || "",
      contentType: attachment.attachmentContentType || "",
      filename: attachment.attachmentFilename || "",
      linkMode: attachment.attachmentLinkMode,
      version: attachment.version || 0,
    };
  }).sort(function (a, b) { return String(a.key || a.id).localeCompare(String(b.key || b.id)); });
  var notes = ((item.getNotes && item.getNotes()) || []).map(function (id) {
    var note = Zotero.Items.get(id);
    if (!note) return { id: id };
    var title = "";
    try { title = note.getNoteTitle ? note.getNoteTitle() : note.getField("title"); } catch (_) {}
    return { key: note.key, title: String(title || "").substring(0, 80), version: note.version || 0 };
  }).sort(function (a, b) { return String(a.key || a.id).localeCompare(String(b.key || b.id)); });
  var citationKey = "";
  try { citationKey = item.getField("citationKey") || ""; } catch (_) {}
  return {
    key: item.key,
    itemID: item.id,
    title: item.getField("title") || "",
    DOI: item.getField("DOI") || "",
    date: item.getField("date") || "",
    itemType: item.itemType,
    extra: item.getField("extra") || "",
    citationKey: citationKey,
    deleted: !!item.deleted,
    version: item.version || 0,
    tags: tags,
    collections: collections,
    attachments: attachments,
    notes: notes,
    nAttachments: attachments.length,
    nNotes: notes.length,
    nTags: tags.length,
    nCollections: collections.length,
  };
}

function _mergePreview(libraryID, keepKey, mergeKeys) {
  var keep = _item(libraryID, keepKey);
  var keepSummary = _summarizeItem(keep);
  var others = [];
  var missing = [];
  for (var key of mergeKeys) {
    var other = Zotero.Items.getByLibraryAndKey(libraryID, key);
    if (!other) missing.push(key);
    else others.push(_summarizeItem(other));
  }
  var keepTagSet = new Set(keepSummary.tags || []);
  var keepCollectionSet = new Set((keepSummary.collections || []).map(function (collection) {
    return collection.key || String(collection.id);
  }));
  var tagsToAdd = [];
  var collectionsToAdd = [];
  var attachmentsToMove = 0;
  var notesToMove = 0;
  for (var summary of others) {
    attachmentsToMove += summary.nAttachments || 0;
    notesToMove += summary.nNotes || 0;
    for (var tag of summary.tags || []) {
      if (!keepTagSet.has(tag)) { keepTagSet.add(tag); tagsToAdd.push(tag); }
    }
    for (var collection of summary.collections || []) {
      var collectionKey = collection.key || String(collection.id);
      if (!keepCollectionSet.has(collectionKey)) {
        keepCollectionSet.add(collectionKey);
        collectionsToAdd.push(collection);
      }
    }
  }
  return {
    keep: keepSummary,
    others: others,
    missing: missing,
    will: {
      move_attachments: attachmentsToMove,
      move_notes: notesToMove,
      add_tags: tagsToAdd,
      add_collections: collectionsToAdd,
      trash_items: others.map(function (other) { return other.key; }),
      preserve_keep_metadata: true,
      warning: "Other-item metadata and citation keys are not copied; review Extra and citationKey before executing.",
    },
  };
}

async function _postImport(item, params) {
  if (params.collectionKey) item.addToCollection(_collection(params.libraryID, params.collectionKey).id);
  for (var tag of params.tags || []) item.addTag(tag);
  if (params.collectionKey || (params.tags || []).length) await item.saveTx();
}

async function _docxProbe() {
  var out = {
    bridge: { active: true, rpc_result: true },
    zotero_integration: { exists: !!Zotero.Integration, application_instantiable: false, error: null },
    libreoffice: { active_document: false, processor: null, error: null },
  };
  try {
    if (!Zotero.Integration) { out.ready = false; return out; }
    var app = Zotero.Integration.getApplication("LibreOffice", "refresh");
    out.zotero_integration.application_instantiable = !!app;
    out.libreoffice.processor = app && app.processorName || "LibreOffice";
    try {
      var document = await app.getActiveDocument();
      out.libreoffice.active_document = !!document;
    } catch (error) { out.libreoffice.error = _errorMessage(error); }
  } catch (error) { out.zotero_integration.error = _errorMessage(error); }
  out.ready = !!(out.bridge.active && out.zotero_integration.exists &&
    out.zotero_integration.application_instantiable && out.libreoffice.active_document);
  return out;
}

async function _docxConvert(payload) {
  var result = { ready: false, converted: false, field_count: 0, citation_field_count: 0,
    bibliography_field_count: 0, document_data_written: false, updated: false };
  try {
    if (!Zotero.Integration) throw new Error("Zotero.Integration is not available");
    var app = Zotero.Integration.getApplication("LibreOffice", "refresh");
    var document = await app.getActiveDocument();
    if (!document) throw new Error("LibreOffice has no active document. Open the output DOCX in LibreOffice and retry.");
    var placeholderIDs = payload.placeholders.map(function (entry) { return entry.placeholder_id; });
    var allPlaceholderIDs = Array.from(placeholderIDs);
    if (payload.bibliography.mode === "auto") {
      if (!payload.bibliography.placeholder) throw new Error("Bibliography placeholder is missing");
      allPlaceholderIDs.push(payload.bibliography.placeholder.placeholder_id);
    }
    var convertedFields = await document.convertPlaceholdersToFields(allPlaceholderIDs, 0, payload.fieldType);
    if (convertedFields.length !== allPlaceholderIDs.length) {
      throw new Error("Converted " + convertedFields.length + " placeholders, expected " + allPlaceholderIDs.length);
    }
    var fields = convertedFields.slice(0, payload.placeholders.length);
    var bibliographyFields = convertedFields.slice(payload.placeholders.length);
    result.citation_field_count = fields.length;
    result.bibliography_field_count = bibliographyFields.length;
    var session = new Zotero.Integration.Session(document, app);
    session.agent = "LibreOffice";
    session._doc = document;
    session.rebuildCiteprocState = true;
    session.progressBar = new Zotero.Integration.Progress(4, false);
    var data = new Zotero.Integration.DocumentData();
    data.style.styleID = payload.style;
    data.style.locale = payload.locale;
    data.style.hasBibliography = payload.bibliography.mode === "auto";
    data.style.bibliographyStyleHasBeenSet = false;
    data.prefs.fieldType = payload.fieldType;
    data.prefs.noteType = 0;
    data.prefs.automaticJournalAbbreviations = false;
    await session.setData(data, true);
    Zotero.Integration.currentSession = session;
    Zotero.Integration.currentDoc = document;
    for (var index = 0; index < fields.length; index++) {
      var citationField = new Zotero.Integration.CitationField(fields[index], "TEMP");
      await citationField.setCode(JSON.stringify(payload.placeholders[index].citation));
    }
    var sessionFields = Array.from(fields);
    if (bibliographyFields.length) {
      var bibliographyField = new Zotero.Integration.BibliographyField(bibliographyFields[0], "TEMP");
      await bibliographyField.clearCode();
      sessionFields.push(bibliographyField);
    }
    session._fields = sessionFields;
    await session.updateFromDocument(false);
    await session.updateDocument(false, true, false);
    await document.setDocumentData(session.data.serialize());
    if (document.complete) await document.complete();
    try {
      var finalFields = Array.from(await document.getFields(payload.fieldType));
      result.field_count = finalFields.length;
      result.citation_field_count = 0;
      result.bibliography_field_count = 0;
      for (var field of finalFields) {
        var code = String(await field.getCode());
        if (code.includes("CSL_BIBLIOGRAPHY") || code.startsWith("BIBL")) result.bibliography_field_count++;
        else if (code.includes("CSL_CITATION") || code.startsWith("ITEM") || code.startsWith("CITATION")) result.citation_field_count++;
      }
    } catch (_) { result.field_count = fields.length + bibliographyFields.length; }
    result.document_data_written = true;
    result.updated = true;
    result.converted = true;
    result.ready = true;
    try { if (session.progressBar) session.progressBar.hide(); } catch (_) {}
    Zotero.Integration.currentDoc = false;
    Zotero.Integration.currentWindow = false;
    Zotero.Integration.currentCommandPromise = Promise.resolve();
    result.integration_state_cleared = true;
    return result;
  } catch (error) {
    try {
      if (Zotero.Integration) {
        Zotero.Integration.currentDoc = false;
        Zotero.Integration.currentWindow = false;
        Zotero.Integration.currentCommandPromise = Promise.resolve();
      }
    } catch (_) {}
    return { ready: false, converted: false, error: _errorMessage(error) };
  }
}

var P = {
  none: {},
  item: { libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 } },
  collection: { libraryID: { type: "integer", required: true }, collectionKey: { type: "string", required: true, maxLength: 64 } },
  plan: { planId: { type: "string", required: true, maxLength: 128 } },
};

var RPC_OPS = {
  "v1.system.ping": { level: "R", schema: P.none, handler: async function () {
    return { protocol: "cli-bridge-rpc", apiVersion: CLI_BRIDGE_API_VERSION, zoteroVersion: Zotero.version };
  }},
  "v1.attachment.importFile": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 },
    path: { type: "string", required: true, maxLength: 4096 },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    var attachment = await Zotero.Attachments.importFromFile({ file: params.path, parentItemID: item.id });
    return { status: "ATTACHED", attachmentKey: attachment.key, itemKey: item.key, title: _shortTitle(item, 60) };
  }},
  "v1.attachment.importStandalone": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, path: { type: "string", required: true, maxLength: 4096 },
    title: { type: "string", required: true, maxLength: 1024 }, collectionKey: { type: "string", maxLength: 64 },
    tags: { type: "array", items: "string", maxItems: 500 },
  }, handler: async function (params) {
    var attachment = await Zotero.Attachments.importFromFile({ file: params.path });
    if (!attachment) throw _rpcError("IMPORT_EMPTY", "Attachment import returned no item", 500);
    attachment.setField("title", params.title);
    if (params.collectionKey) attachment.addToCollection(_collection(params.libraryID, params.collectionKey).id);
    for (var tag of params.tags || []) attachment.addTag(tag);
    await attachment.saveTx();
    return { ok: true, key: attachment.key, title: attachment.getField("title") };
  }},
  "v1.attachment.findAvailablePDF": { level: "M", schema: P.item, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    var attachment = await Zotero.Attachments.addAvailablePDF(item);
    return attachment ? { status: "FOUND", attachmentKey: attachment.key } : { status: "NOT_FOUND", title: _shortTitle(item, 60) };
  }},
  "v1.attachment.checkPDF": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 },
    timeoutSeconds: { type: "integer" },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    for (var id of item.getAttachments()) {
      var attachment = Zotero.Items.get(id);
      if (attachment && attachment.attachmentContentType === "application/pdf") return { status: "FOUND", attachmentKey: attachment.key };
    }
    return { status: "TIMEOUT", message: "No PDF attachment is present after the lookup timeout." };
  }},
  "v1.item.updateFields": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 },
    fields: { type: "object", required: true },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    var fields = Object.entries(params.fields);
    if (!fields.length || fields.length > 100) throw _rpcError("INVALID_FIELDS", "fields must contain 1 to 100 entries");
    for (var entry of fields) {
      if (entry[0].length > 128 || typeof entry[1] !== "string" || entry[1].length > 100000) throw _rpcError("INVALID_FIELDS", "Invalid field name or value");
      item.setField(entry[0], entry[1]);
    }
    await item.saveTx();
    return { status: "UPDATED", itemKey: item.key, fields: fields.map(function (entry) { return entry[0]; }) };
  }},
  "v1.item.updateTags": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 },
    add: { type: "array", items: "string", maxItems: 500 }, remove: { type: "array", items: "string", maxItems: 500 },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    for (var tag of params.add || []) item.addTag(tag);
    for (var removed of params.remove || []) item.removeTag(removed);
    await item.saveTx();
    return { status: "UPDATED", itemKey: item.key, tags: item.getTags() };
  }},
  "v1.item.trash.plan": { level: "R", schema: P.item, handler: async function (params) {
    var summary = _summarizeItem(_item(params.libraryID, params.itemKey));
    return _newPlan("item-trash", params, _canonical(summary), { item: summary, will: { move_to_trash: [summary.key], permanent_delete: false } });
  }},
  "v1.item.trash.execute": { level: "M+", schema: P.plan, handler: async function (params) {
    var plan = _takePlan(params.planId, "item-trash");
    var item = _item(plan.descriptor.libraryID, plan.descriptor.itemKey);
    if (_canonical(_summarizeItem(item)) !== plan.snapshot) throw _rpcError("PLAN_STALE", "Item changed after the plan was created", 409);
    item.deleted = true;
    await item.saveTx();
    _consumePlan(params.planId);
    return { status: "TRASHED", itemKey: item.key, recoverable: true };
  }},
  "v1.items.findDuplicates": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, limit: { type: "integer" },
  }, handler: async function (params) {
    var duplicates = new Zotero.Duplicates(params.libraryID);
    await duplicates._findDuplicates();
    var map = duplicates.getSetItemsByItemID();
    var items = Object.keys(map).map(Number).filter(Boolean).map(function (id) { return Zotero.Items.get(id); })
      .filter(function (item) { return item && !item.isAttachment() && !item.isNote(); });
    var limit = Math.min(Math.max(params.limit || 50, 1), 500);
    return { count: items.length, items: items.slice(0, limit).map(function (item) {
      return { key: item.key, title: _shortTitle(item, 80), date: item.getField("date"), setID: map[item.id] };
    }) };
  }},
  "v1.item.getAnnotations": { level: "R", schema: P.item, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey);
    if (item.isAttachment && item.isAttachment()) item = Zotero.Items.get(item.parentItemID);
    if (!item) throw _rpcError("PARENT_NOT_FOUND", "Attachment has no parent item", 404);
    var annotations = [];
    for (var id of item.getAttachments()) {
      var attachment = Zotero.Items.get(id);
      if (!attachment || !attachment.isPDFAttachment || !attachment.isPDFAttachment()) continue;
      try {
        annotations = annotations.concat(attachment.getAnnotations().map(function (annotation) {
          return { type: annotation.annotationType, text: String(annotation.annotationText || "").substring(0, 200),
            comment: annotation.annotationComment || "", color: annotation.annotationColor || "", page: annotation.annotationPageLabel || "" };
        }));
      } catch (_) {}
    }
    return { count: annotations.length, annotations: annotations };
  }},
  "v1.import.identifier": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, identifierType: { type: "string", required: true, maxLength: 8 },
    value: { type: "string", required: true, maxLength: 1024 }, collectionKey: { type: "string", maxLength: 64 },
    tags: { type: "array", items: "string", maxItems: 500 },
  }, handler: async function (params) {
    if (params.identifierType !== "DOI" && params.identifierType !== "PMID") throw _rpcError("INVALID_IDENTIFIER", "identifierType must be DOI or PMID");
    var translate = new Zotero.Translate.Search();
    var identifier = {}; identifier[params.identifierType] = params.value;
    translate.setIdentifier(identifier);
    var translators = await translate.getTranslators();
    if (!translators || !translators.length) return { ok: false, code: "NO_TRANSLATOR", error: "No translator is available", identifier: params.value };
    translate.setTranslator(translators);
    var items = await translate.translate({ libraryID: params.libraryID });
    if (!items || !items.length) return { ok: false, code: "TRANSLATOR_EMPTY", error: "Translator returned no items", identifier: params.value };
    var item = items[0];
    await _postImport(item, params);
    return { ok: true, code: "IMPORTED", key: item.key, title: item.getField("title"), DOI: item.getField("DOI") || "", source: "zotero-translator" };
  }},
  "v1.items.findByDOI": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, doi: { type: "string", required: true, maxLength: 1024 }, limit: { type: "integer" },
  }, handler: async function (params) {
    var search = new Zotero.Search(); search.libraryID = params.libraryID; search.addCondition("DOI", "is", params.doi);
    var items = await Zotero.Items.getAsync(await search.search());
    return items.filter(function (item) { return item.isRegularItem(); }).slice(0, Math.min(Math.max(params.limit || 20, 1), 500)).map(function (item) {
      return { key: item.key, title: item.getField("title"), DOI: item.getField("DOI"), date: item.getField("date") };
    });
  }},
  "v1.collection.itemsMissingPDF": { level: "R", schema: P.collection, handler: async function (params) {
    var collection = _collection(params.libraryID, params.collectionKey);
    var items = collection.getChildItems(true).map(function (id) { return Zotero.Items.get(id); })
      .filter(function (item) { return item && item.isRegularItem && item.isRegularItem(); });
    var missing = [];
    for (var item of items) {
      var hasPDF = item.getAttachments().some(function (id) {
        var attachment = Zotero.Items.get(id); return attachment && attachment.attachmentContentType === "application/pdf";
      });
      if (!hasPDF) missing.push({ key: item.key, title: item.getField("title"), DOI: item.getField("DOI") || "" });
    }
    return { ok: true, total: items.length, missing: missing, missing_count: missing.length };
  }},
  "v1.items.searchFulltext": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, query: { type: "string", required: true, maxLength: 10000 }, limit: { type: "integer" },
  }, handler: async function (params) {
    var search = new Zotero.Search(); search.libraryID = params.libraryID; search.addCondition("fulltextContent", "contains", params.query);
    var items = await Zotero.Items.getAsync(await search.search());
    return items.slice(0, Math.min(Math.max(params.limit || 10, 1), 500)).map(function (item) {
      return { key: item.key, title: item.getField("title"), date: item.getField("date") };
    });
  }},
  "v1.annotations.search": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, query: { type: "string", maxLength: 10000 },
    colors: { type: "array", items: "string", maxItems: 50 }, limit: { type: "integer" },
  }, handler: async function (params) {
    var search = new Zotero.Search(); search.libraryID = params.libraryID;
    if (params.query) search.addCondition("annotationText", "contains", params.query);
    else search.addCondition("itemType", "is", "annotation");
    var annotations = await Zotero.Items.getAsync(await search.search());
    var colors = params.colors || [];
    return annotations.filter(function (annotation) { return !colors.length || colors.includes(annotation.annotationColor); })
      .slice(0, Math.min(Math.max(params.limit || 20, 1), 500)).map(function (annotation) {
        var parent = Zotero.Items.get(annotation.parentItemID);
        var grandparent = parent ? Zotero.Items.get(parent.parentItemID) : null;
        return { type: annotation.annotationType, text: String(annotation.annotationText || "").substring(0, 200),
          comment: annotation.annotationComment || "", color: annotation.annotationColor || "", page: annotation.annotationPageLabel || "",
          parentTitle: grandparent ? _shortTitle(grandparent, 60) : (parent ? _shortTitle(parent, 60) : "") };
      });
  }},
  "v1.collection.addItem": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 }, collectionKey: { type: "string", required: true, maxLength: 64 },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey); var collection = _collection(params.libraryID, params.collectionKey);
    item.addToCollection(collection.id); await item.saveTx();
    return { status: "ADDED", itemKey: item.key, collectionKey: collection.key };
  }},
  "v1.collection.moveItem": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 },
    targetCollectionKey: { type: "string", required: true, maxLength: 64 }, fromCollectionKeys: { type: "array", items: "string", maxItems: 500 },
    allOtherCollections: { type: "boolean" },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey); var target = _collection(params.libraryID, params.targetCollectionKey);
    item.addToCollection(target.id);
    var fromKeys = params.fromCollectionKeys || [];
    for (var id of item.getCollections()) {
      if (id === target.id) continue;
      var collection = Zotero.Collections.get(id);
      if (params.allOtherCollections || (collection && fromKeys.includes(collection.key))) item.removeFromCollection(id);
    }
    await item.saveTx();
    return { ok: true, key: item.key, target: target.key, collections: item.getCollections() };
  }},
  "v1.collection.removeItem": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 }, collectionKey: { type: "string", required: true, maxLength: 64 },
  }, handler: async function (params) {
    var item = _item(params.libraryID, params.itemKey); var collection = _collection(params.libraryID, params.collectionKey);
    item.removeFromCollection(collection.id); await item.saveTx();
    return { status: "REMOVED", itemKey: item.key, collectionKey: collection.key };
  }},
  "v1.collection.create": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, name: { type: "string", required: true, maxLength: 1024 }, parentKey: { type: "string", maxLength: 64 },
  }, handler: async function (params) {
    var collection = new Zotero.Collection(); collection.name = params.name; collection.libraryID = params.libraryID;
    if (params.parentKey) collection.parentID = _collection(params.libraryID, params.parentKey).id;
    await collection.saveTx();
    return { key: collection.key, id: collection.id, name: collection.name, libraryID: params.libraryID };
  }},
  "v1.collection.delete.plan": { level: "R", schema: P.collection, handler: async function (params) {
    var collection = _collection(params.libraryID, params.collectionKey);
    var snapshot = { key: collection.key, name: collection.name, parentID: collection.parentID || null,
      version: collection.version || 0, childCollectionIDs: (collection.getChildCollections ? collection.getChildCollections().map(function (child) { return child.id; }) : []),
      itemIDs: collection.getChildItems(true).slice().sort(function (a, b) { return a - b; }) };
    return _newPlan("collection-delete", params, _canonical(snapshot), { collection: snapshot,
      will: { move_collection_to_trash: collection.key, delete_items: false, recoverable: true } });
  }},
  "v1.collection.delete.execute": { level: "M+", schema: P.plan, handler: async function (params) {
    var plan = _takePlan(params.planId, "collection-delete"); var collection = _collection(plan.descriptor.libraryID, plan.descriptor.collectionKey);
    var snapshot = { key: collection.key, name: collection.name, parentID: collection.parentID || null,
      version: collection.version || 0, childCollectionIDs: (collection.getChildCollections ? collection.getChildCollections().map(function (child) { return child.id; }) : []),
      itemIDs: collection.getChildItems(true).slice().sort(function (a, b) { return a - b; }) };
    if (_canonical(snapshot) !== plan.snapshot) throw _rpcError("PLAN_STALE", "Collection changed after the plan was created", 409);
    var key = collection.key; collection.deleted = true; await collection.saveTx({ deleteItems: false }); _consumePlan(params.planId);
    return { status: "TRASHED", collectionKey: key, itemsRetained: true, recoverable: true };
  }},
  "v1.collection.update": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, collectionKey: { type: "string", required: true, maxLength: 64 },
    name: { type: "string", maxLength: 1024 }, parentKey: { type: "string", maxLength: 64 },
  }, handler: async function (params) {
    var collection = _collection(params.libraryID, params.collectionKey);
    if (params.name !== undefined && params.name !== null) collection.name = params.name;
    if (params.parentKey !== undefined && params.parentKey !== null) collection.parentID = _collection(params.libraryID, params.parentKey).id;
    await collection.saveTx(); return { status: "UPDATED", collectionKey: collection.key, name: collection.name };
  }},
  "v1.collection.stats": { level: "R", schema: P.collection, handler: async function (params) {
    var collection = _collection(params.libraryID, params.collectionKey);
    var items = collection.getChildItems(true).map(function (id) { return Zotero.Items.get(id); })
      .filter(function (item) { return item && !item.isAttachment() && !item.isNote(); });
    var withPDF = items.filter(function (item) { return item.getAttachments().some(function (id) {
      var attachment = Zotero.Items.get(id); return attachment && attachment.attachmentContentType === "application/pdf";
    }); }).length;
    var years = {}; var journals = {};
    items.forEach(function (item) {
      var year = String(item.getField("date") || "").substring(0, 4); if (year) years[year] = (years[year] || 0) + 1;
      var journal = item.getField("publicationTitle") || ""; if (journal) journals[journal] = (journals[journal] || 0) + 1;
    });
    return { total: items.length, withPDF: withPDF, noPDF: items.length - withPDF, byYear: years,
      topJournals: Object.entries(journals).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 10).map(function (entry) { return { journal: entry[0], count: entry[1] }; }) };
  }},
  "v1.note.add": { level: "M", schema: {
    libraryID: { type: "integer", required: true }, itemKey: { type: "string", required: true, maxLength: 64 }, html: { type: "string", required: true, maxLength: 900000 },
  }, handler: async function (params) {
    var parent = _item(params.libraryID, params.itemKey); var note = new Zotero.Item("note");
    note.libraryID = params.libraryID; note.parentItemID = parent.id; note.setNote(params.html); await note.saveTx();
    return { key: note.key, itemID: note.id, title: _shortTitle(parent, 60) };
  }},
  "v1.merge.plan": { level: "R", schema: {
    libraryID: { type: "integer", required: true }, keepKey: { type: "string", required: true, maxLength: 64 }, mergeKeys: { type: "array", items: "string", required: true, maxItems: 100 },
  }, handler: async function (params) {
    var mergeKeys = params.mergeKeys.filter(function (key) { return key && key !== params.keepKey; });
    if (!mergeKeys.length) throw _rpcError("INVALID_MERGE", "At least one distinct merge item is required");
    var preview = _mergePreview(params.libraryID, params.keepKey, mergeKeys);
    if (preview.missing.length) throw _rpcError("ITEMS_MISSING", "One or more merge items are missing", 409);
    return _newPlan("merge", { libraryID: params.libraryID, keepKey: params.keepKey, mergeKeys: mergeKeys }, _canonical({ keep: preview.keep, others: preview.others }), preview);
  }},
  "v1.merge.execute": { level: "M+", schema: P.plan, handler: async function (params) {
    var plan = _takePlan(params.planId, "merge"); var descriptor = plan.descriptor;
    var preview = _mergePreview(descriptor.libraryID, descriptor.keepKey, descriptor.mergeKeys);
    if (preview.missing.length || _canonical({ keep: preview.keep, others: preview.others }) !== plan.snapshot) {
      throw _rpcError("PLAN_STALE", "Merge items changed after the plan was created", 409);
    }
    var movedChildren = 0;
    await Zotero.DB.executeTransaction(async function () {
      var keep = _item(descriptor.libraryID, descriptor.keepKey);
      for (var key of descriptor.mergeKeys) {
        var other = _item(descriptor.libraryID, key);
        var childIDs = other.getAttachments().concat(other.getNotes ? other.getNotes() : []);
        for (var childID of childIDs) {
          var child = Zotero.Items.get(childID); if (!child) continue;
          child.parentItemID = keep.id; await child.save(); movedChildren++;
        }
        for (var collectionID of other.getCollections()) keep.addToCollection(collectionID);
        for (var tag of other.getTags()) keep.addTag(tag.tag || tag);
        await keep.save(); other.deleted = true; await other.save();
      }
    });
    _consumePlan(params.planId);
    return { status: "MERGED", keepKey: descriptor.keepKey, trashedItems: descriptor.mergeKeys, movedChildren: movedChildren };
  }},
  "v1.docx.probe": { level: "R", schema: P.none, handler: async function () { return _docxProbe(); } },
  "v1.docx.convert": { level: "M", schema: {
    placeholders: { type: "array", required: true, maxItems: 10000 }, bibliography: { type: "object", required: true },
    style: { type: "string", required: true, maxLength: 2048 }, locale: { type: "string", required: true, maxLength: 64 },
    fieldType: { type: "string", required: true, maxLength: 64 },
  }, handler: async function (params) {
    if (!params.placeholders.every(function (entry) { return entry && typeof entry === "object" && typeof entry.placeholder_id === "string" && entry.citation && typeof entry.citation === "object"; })) {
      throw _rpcError("INVALID_PLACEHOLDER", "Each placeholder needs a string placeholder_id and citation object");
    }
    if (!params.bibliography || !["auto", "none"].includes(params.bibliography.mode)) throw _rpcError("INVALID_BIBLIOGRAPHY", "Invalid bibliography mode");
    if (!["Bookmark", "ReferenceMark"].includes(params.fieldType)) throw _rpcError("INVALID_FIELD_TYPE", "Unsupported field type");
    return _docxConvert(params);
  }},
  "v1.sync.run": { level: "M", schema: P.none, handler: async function () {
    if (!Zotero.Sync || !Zotero.Sync.Runner || !Zotero.Sync.Runner.sync) throw _rpcError("SYNC_UNAVAILABLE", "Zotero sync runner is unavailable", 503);
    await Zotero.Sync.Runner.sync(); return { status: "SYNC_COMPLETED" };
  }},
};

async function _handleRPC(options) {
  var headers = options.headers || {};
  if (headers.origin || headers.Origin) return _jsonResponse(403, { ok: false, error: { code: "ORIGIN_FORBIDDEN", message: "Origin requests are not allowed" } });
  var suppliedToken = headers["x-zotero-cli-token"] || headers["X-Zotero-CLI-Token"];
  if (!_constantTimeEqual(suppliedToken, CLI_BRIDGE_TOKEN)) return _jsonResponse(401, { ok: false, error: { code: "AUTH_FAILED", message: "Invalid bridge token" } });
  var body = options.data;
  if (typeof body !== "string") return _jsonResponse(400, { ok: false, error: { code: "INVALID_BODY", message: "Request body must be JSON text" } });
  if (body.length > CLI_BRIDGE_MAX_BODY) return _jsonResponse(413, { ok: false, error: { code: "BODY_TOO_LARGE", message: "Request body is too large" } });
  var request;
  try { request = JSON.parse(body); } catch (_) { return _jsonResponse(400, { ok: false, error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } }); }
  try {
    _validateShape(request, {
      apiVersion: { type: "integer", required: true }, requestId: { type: "string", required: true, maxLength: 128 },
      op: { type: "string", required: true, maxLength: 128 }, params: { type: "object", required: true },
    }, "request");
    if (request.apiVersion !== CLI_BRIDGE_API_VERSION) throw _rpcError("UNSUPPORTED_VERSION", "Unsupported API version", 400);
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(request.requestId)) throw _rpcError("INVALID_REQUEST_ID", "Invalid requestId");
    var operation = RPC_OPS[request.op];
    if (!operation) throw _rpcError("UNKNOWN_OPERATION", "Unknown operation: " + request.op, 404);
    _validateShape(request.params, operation.schema, "params");
    var fingerprint = _canonical({ apiVersion: request.apiVersion, op: request.op, params: request.params });
    if (operation.level !== "R" && cliBridgeMutationCache.has(request.requestId)) {
      var cached = cliBridgeMutationCache.get(request.requestId);
      if (cached.fingerprint !== fingerprint) throw _rpcError("REQUEST_ID_CONFLICT", "requestId was already used for a different mutation", 409);
      var replay = JSON.parse(cached.response[2]); replay.replayed = true;
      return _jsonResponse(cached.response[0], replay);
    }
    var result = await operation.handler(request.params);
    var payload = { apiVersion: CLI_BRIDGE_API_VERSION, requestId: request.requestId, op: request.op,
      level: operation.level, ok: true, result: typeof result === "undefined" ? null : result };
    var response = _jsonResponse(200, payload);
    if (operation.level !== "R") _rememberMutation(request.requestId, fingerprint, response);
    Zotero.debug("[CLI Bridge] completed " + request.op + " request=" + request.requestId);
    return response;
  } catch (error) {
    var status = error.httpStatus || 500;
    var payload = { apiVersion: CLI_BRIDGE_API_VERSION, requestId: request && request.requestId || null,
      op: request && request.op || null, ok: false, error: { code: error.rpcCode || "INTERNAL_ERROR", message: _errorMessage(error) } };
    return _jsonResponse(status, payload);
  }
}

function startup({ id, version, rootURI }) {
  cliBridgeEndpoint = function () {};
  cliBridgeEndpoint.prototype = {
    supportedMethods: ["POST"],
    supportedDataTypes: ["application/json"],
    permitBookmarklet: false,
    init: _handleRPC,
  };
  Zotero.Server.Endpoints["/cli-bridge/rpc"] = cliBridgeEndpoint;
  Zotero.debug("[CLI Bridge] authenticated RPC endpoint registered");
}

function shutdown() {
  delete Zotero.Server.Endpoints["/cli-bridge/rpc"];
  cliBridgePlans.clear();
  cliBridgeMutationCache.clear();
  cliBridgeEndpoint = null;
  Zotero.debug("[CLI Bridge] authenticated RPC endpoint removed");
}

function install() {}
function uninstall() {}
