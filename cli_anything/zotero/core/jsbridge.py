"""Authenticated, versioned RPC client for the Zotero CLI Bridge plugin.

The bridge accepts a fixed operation name and JSON parameters. No client input
is interpreted as JavaScript. Privileged operations are implemented in the
plugin's static dispatch table.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
import uuid
from typing import Any


_DEFAULT_PORT = 23119
_API_VERSION = 1


def _bridge_url(port: int) -> str:
    return f"http://localhost:{port}/cli-bridge/rpc"


def _auth_headers(token: str | None) -> dict[str, str]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if token:
        headers["X-Zotero-CLI-Token"] = token
    return headers


def _error_message(payload: Any, fallback: str) -> tuple[str, str | None]:
    if isinstance(payload, dict):
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or fallback), str(error.get("code") or "") or None
        if error:
            return str(error), str(payload.get("code") or "") or None
    if isinstance(payload, str) and payload.strip():
        return payload.strip(), None
    return fallback, None


def _format_bridge_error(payload: Any) -> str:
    """Return a stable human-readable RPC error for legacy callers/tests."""
    return _error_message(payload, "unknown bridge error")[0]


def _rpc_http(
    op: str,
    params: dict[str, Any] | None,
    *,
    port: int,
    token: str | None,
    timeout: int,
    request_id: str | None = None,
) -> dict[str, Any]:
    request_id = request_id or str(uuid.uuid4())
    request_payload = {
        "apiVersion": _API_VERSION,
        "requestId": request_id,
        "op": op,
        "params": params or {},
    }
    request = urllib.request.Request(
        _bridge_url(port),
        data=json.dumps(request_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
        headers=_auth_headers(token),
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", errors="replace")
            payload = json.loads(raw)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = raw
        message, code = _error_message(payload, f"HTTP {exc.code}")
        return {
            "ok": False,
            "data": None,
            "error": message,
            "code": code or f"HTTP_{exc.code}",
            "http_status": exc.code,
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }
    except json.JSONDecodeError as exc:
        return {
            "ok": False,
            "data": None,
            "error": f"Bridge returned invalid JSON: {exc}",
            "code": "INVALID_RESPONSE",
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }
    except TimeoutError as exc:
        return {
            "ok": False,
            "data": None,
            "error": f"Bridge request timed out: {exc}",
            "code": "TIMEOUT",
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }
    except Exception as exc:
        message = str(exc)
        code = "TIMEOUT" if "timed out" in message.lower() else "TRANSPORT_ERROR"
        return {
            "ok": False,
            "data": None,
            "error": message,
            "code": code,
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }

    if not isinstance(payload, dict):
        return {
            "ok": False,
            "data": None,
            "error": "Bridge response must be a JSON object",
            "code": "INVALID_RESPONSE",
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }
    if (
        payload.get("apiVersion") != _API_VERSION
        or payload.get("requestId") != request_id
        or payload.get("op") != op
    ):
        return {
            "ok": False,
            "data": None,
            "error": "Bridge response does not match the request",
            "code": "RESPONSE_MISMATCH",
            "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
        }
    rpc_meta = {
        "apiVersion": payload.get("apiVersion"),
        "requestId": payload.get("requestId") or request_id,
        "op": payload.get("op") or op,
        "level": payload.get("level"),
        "replayed": bool(payload.get("replayed")),
    }
    if payload.get("ok") is not True:
        message, code = _error_message(payload, "unknown bridge error")
        return {"ok": False, "data": None, "error": message, "code": code or "RPC_ERROR", "rpc": rpc_meta}
    return {"ok": True, "data": payload.get("result"), "error": None, "rpc": rpc_meta}


class JSBridgeClient:
    """Compatibility name for the authenticated Zotero RPC client."""

    def __init__(self, port: int = _DEFAULT_PORT, token: str | None = None) -> None:
        self.port = int(port)
        self.token = token

    def rpc(
        self,
        op: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: int = 30,
        request_id: str | None = None,
    ) -> dict[str, Any]:
        if not self.token:
            return {
                "ok": False,
                "data": None,
                "error": "CLI Bridge token is missing. Rebuild/install the plugin for this Zotero profile.",
                "code": "BRIDGE_TOKEN_MISSING",
                "rpc": {"apiVersion": _API_VERSION, "requestId": request_id, "op": op},
            }
        return _rpc_http(
            op,
            params,
            port=self.port,
            token=self.token,
            timeout=max(1, int(timeout)),
            request_id=request_id,
        )

    def bridge_endpoint_active(self) -> bool:
        result = self.rpc("v1.system.ping", timeout=3)
        data = result.get("data")
        return bool(result.get("ok") and isinstance(data, dict) and data.get("protocol") == "cli-bridge-rpc")

    def ensure_bridge(self) -> dict[str, Any]:
        if self.bridge_endpoint_active():
            return {"ok": True, "data": "Authenticated RPC bridge is active", "error": None}
        return {
            "ok": False,
            "data": None,
            "error": (
                "Authenticated RPC Bridge is unavailable. Run: zotero-cli app install-plugin, "
                "install the generated XPI, and restart Zotero."
            ),
            "code": "BRIDGE_UNAVAILABLE",
        }

    def system_info(self) -> dict[str, Any]:
        return self.rpc("v1.system.ping", timeout=5)

    def attach_pdf(self, item_key: str, pdf_path: str, *, library_id: int = 1) -> dict[str, Any]:
        abs_path = os.path.abspath(pdf_path)
        if not os.path.isfile(abs_path):
            return {"ok": False, "data": None, "error": f"File not found: {abs_path}", "code": "FILE_NOT_FOUND"}
        return self.rpc(
            "v1.attachment.importFile",
            {"libraryID": library_id, "itemKey": item_key, "path": abs_path},
            timeout=15,
        )

    def import_standalone_pdf(
        self,
        pdf_path: str,
        *,
        title: str,
        collection_key: str | None = None,
        tags: list[str] | None = None,
        library_id: int = 1,
    ) -> dict[str, Any]:
        abs_path = os.path.abspath(pdf_path)
        if not os.path.isfile(abs_path):
            return {"ok": False, "data": None, "error": f"File not found: {abs_path}", "code": "FILE_NOT_FOUND"}
        return self.rpc(
            "v1.attachment.importStandalone",
            {
                "libraryID": library_id,
                "path": abs_path,
                "title": title,
                "collectionKey": collection_key,
                "tags": tags or [],
            },
            timeout=30,
        )

    def find_pdf(self, item_key: str, *, library_id: int = 1, timeout: int = 30) -> dict[str, Any]:
        result = self.rpc(
            "v1.attachment.findAvailablePDF",
            {"libraryID": library_id, "itemKey": item_key},
            timeout=timeout,
        )
        if result.get("ok") or result.get("code") != "TIMEOUT":
            return result
        return self.rpc(
            "v1.attachment.checkPDF",
            {"libraryID": library_id, "itemKey": item_key, "timeoutSeconds": timeout},
            timeout=10,
        )

    def update_item_fields(self, item_key: str, fields_dict: dict[str, str], *, library_id: int = 1) -> dict[str, Any]:
        if not fields_dict:
            return {"ok": False, "data": None, "error": "No fields provided", "code": "INVALID_PARAMS"}
        return self.rpc(
            "v1.item.updateFields",
            {"libraryID": library_id, "itemKey": item_key, "fields": fields_dict},
            timeout=10,
        )

    def manage_tags(
        self,
        item_key: str,
        add_tags: list[str],
        remove_tags: list[str],
        *,
        library_id: int = 1,
    ) -> dict[str, Any]:
        if not add_tags and not remove_tags:
            return {"ok": False, "data": None, "error": "No tags to add or remove", "code": "INVALID_PARAMS"}
        return self.rpc(
            "v1.item.updateTags",
            {"libraryID": library_id, "itemKey": item_key, "add": add_tags, "remove": remove_tags},
            timeout=10,
        )

    def plan_item_trash(self, item_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc("v1.item.trash.plan", {"libraryID": library_id, "itemKey": item_key}, timeout=10)

    def execute_item_trash(self, plan_id: str, *, request_id: str | None = None) -> dict[str, Any]:
        return self.rpc("v1.item.trash.execute", {"planId": plan_id}, timeout=15, request_id=request_id)

    def find_duplicates(self, *, limit: int = 50, library_id: int = 1) -> dict[str, Any]:
        return self.rpc("v1.items.findDuplicates", {"libraryID": library_id, "limit": limit}, timeout=15)

    def get_annotations(self, item_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc("v1.item.getAnnotations", {"libraryID": library_id, "itemKey": item_key}, timeout=10)

    def import_from_doi(
        self,
        doi: str,
        *,
        collection_key: str | None = None,
        tags: list[str] | None = None,
        library_id: int = 1,
    ) -> dict[str, Any]:
        return self._import_identifier(
            "DOI", doi, collection_key=collection_key, tags=tags, library_id=library_id
        )

    def import_from_pmid(
        self,
        pmid: str,
        *,
        collection_key: str | None = None,
        tags: list[str] | None = None,
        library_id: int = 1,
    ) -> dict[str, Any]:
        return self._import_identifier(
            "PMID", pmid, collection_key=collection_key, tags=tags, library_id=library_id
        )

    def _import_identifier(
        self,
        identifier_type: str,
        value: str,
        *,
        collection_key: str | None,
        tags: list[str] | None,
        library_id: int,
    ) -> dict[str, Any]:
        return self.rpc(
            "v1.import.identifier",
            {
                "libraryID": library_id,
                "identifierType": identifier_type,
                "value": value,
                "collectionKey": collection_key,
                "tags": tags or [],
            },
            timeout=60,
        )

    def find_items_by_doi(self, doi: str, *, library_id: int = 1, limit: int = 20) -> dict[str, Any]:
        return self.rpc("v1.items.findByDOI", {"libraryID": library_id, "doi": doi, "limit": limit}, timeout=10)

    def list_items_missing_pdf(self, collection_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.itemsMissingPDF",
            {"libraryID": library_id, "collectionKey": collection_key},
            timeout=15,
        )

    def search_fulltext(self, query: str, *, limit: int = 10, library_id: int = 1) -> dict[str, Any]:
        return self.rpc("v1.items.searchFulltext", {"libraryID": library_id, "query": query, "limit": limit}, timeout=15)

    def search_annotations(
        self,
        query: str = "",
        *,
        colors: list[str] | None = None,
        limit: int = 20,
        library_id: int = 1,
    ) -> dict[str, Any]:
        return self.rpc(
            "v1.annotations.search",
            {"libraryID": library_id, "query": query, "colors": colors or [], "limit": limit},
            timeout=15,
        )

    def add_to_collection(self, item_key: str, collection_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.addItem",
            {"libraryID": library_id, "itemKey": item_key, "collectionKey": collection_key},
            timeout=10,
        )

    def move_to_collection(
        self,
        item_key: str,
        collection_key: str,
        *,
        from_keys: list[str] | None = None,
        all_other_collections: bool = False,
        library_id: int = 1,
    ) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.moveItem",
            {
                "libraryID": library_id,
                "itemKey": item_key,
                "targetCollectionKey": collection_key,
                "fromCollectionKeys": from_keys or [],
                "allOtherCollections": bool(all_other_collections),
            },
            timeout=10,
        )

    def remove_from_collection(self, item_key: str, collection_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.removeItem",
            {"libraryID": library_id, "itemKey": item_key, "collectionKey": collection_key},
            timeout=10,
        )

    def create_collection(self, name: str, *, parent_key: str | None = None, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.create",
            {"libraryID": library_id, "name": name, "parentKey": parent_key},
            timeout=10,
        )

    def plan_collection_delete(self, collection_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.collection.delete.plan",
            {"libraryID": library_id, "collectionKey": collection_key},
            timeout=10,
        )

    def execute_collection_delete(self, plan_id: str, *, request_id: str | None = None) -> dict[str, Any]:
        return self.rpc("v1.collection.delete.execute", {"planId": plan_id}, timeout=15, request_id=request_id)

    def update_collection(
        self,
        collection_key: str,
        *,
        name: str | None = None,
        parent_key: str | None = None,
        library_id: int = 1,
    ) -> dict[str, Any]:
        if name is None and parent_key is None:
            return {"ok": False, "data": None, "error": "No changes specified", "code": "INVALID_PARAMS"}
        return self.rpc(
            "v1.collection.update",
            {"libraryID": library_id, "collectionKey": collection_key, "name": name, "parentKey": parent_key},
            timeout=10,
        )

    def collection_stats(self, collection_key: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc("v1.collection.stats", {"libraryID": library_id, "collectionKey": collection_key}, timeout=15)

    def add_note(self, item_key: str, note_html: str, *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.note.add",
            {"libraryID": library_id, "itemKey": item_key, "html": note_html},
            timeout=15,
        )

    def plan_merge(self, keep_key: str, merge_keys: list[str], *, library_id: int = 1) -> dict[str, Any]:
        return self.rpc(
            "v1.merge.plan",
            {"libraryID": library_id, "keepKey": keep_key, "mergeKeys": merge_keys},
            timeout=20,
        )

    def execute_merge(self, plan_id: str, *, request_id: str | None = None) -> dict[str, Any]:
        return self.rpc("v1.merge.execute", {"planId": plan_id}, timeout=60, request_id=request_id)

    def docx_probe(self) -> dict[str, Any]:
        return self.rpc("v1.docx.probe", timeout=15)

    def docx_convert(
        self,
        *,
        placeholders: list[dict[str, Any]],
        bibliography_placeholder: dict[str, Any] | None,
        style: str,
        locale: str,
        field_type: str,
        bibliography: str,
    ) -> dict[str, Any]:
        return self.rpc(
            "v1.docx.convert",
            {
                "placeholders": placeholders,
                "bibliography": {"mode": bibliography, "placeholder": bibliography_placeholder},
                "style": style,
                "locale": locale,
                "fieldType": field_type,
            },
            timeout=75,
        )

    def trigger_sync(self) -> dict[str, Any]:
        return self.rpc("v1.sync.run", timeout=60)

    def find_pdfs_in_collection(
        self,
        collection_key: str,
        *,
        library_id: int = 1,
        timeout_per_item: int = 45,
        limit: int | None = None,
    ) -> dict[str, Any]:
        listed = self.list_items_missing_pdf(collection_key, library_id=library_id)
        if not listed.get("ok"):
            return listed
        payload = listed.get("data")
        if not isinstance(payload, dict) or payload.get("ok") is False:
            return {
                "ok": False,
                "data": None,
                "error": (payload or {}).get("error") if isinstance(payload, dict) else "failed to list missing PDFs",
            }
        missing = list(payload.get("missing") or [])
        if limit is not None:
            missing = missing[: max(0, int(limit))]
        details: list[dict[str, Any]] = []
        found = 0
        for entry in missing:
            key = entry.get("key")
            if not key:
                details.append({"key": None, "status": "ERROR", "error": "missing item key"})
                continue
            result = self.find_pdf(key, library_id=library_id, timeout=timeout_per_item)
            data = result.get("data")
            status = data.get("status") if isinstance(data, dict) else "ERROR"
            if status == "FOUND":
                found += 1
            details.append(
                {
                    "key": key,
                    "title": (entry.get("title") or "")[:60],
                    "DOI": entry.get("DOI") or "",
                    "status": status or "UNKNOWN",
                    "attachment_key": data.get("attachmentKey") if isinstance(data, dict) else None,
                    "message": data.get("message") if isinstance(data, dict) else result.get("error"),
                }
            )
        summary = {
            "ok": True,
            "collection": collection_key,
            "total_in_collection": payload.get("total"),
            "checked": len(missing),
            "found": found,
            "not_found": sum(1 for d in details if d["status"] == "NOT_FOUND"),
            "timeouts": sum(1 for d in details if d["status"] == "TIMEOUT"),
            "errors": sum(1 for d in details if d["status"] == "ERROR"),
            "details": details,
            "strategy": "per-item",
            "timeout_per_item": timeout_per_item,
        }
        return {"ok": True, "data": summary, "error": None}


def _default_port() -> int:
    raw = os.environ.get("ZOTERO_HTTP_PORT", "").strip()
    if raw:
        try:
            return int(raw)
        except ValueError:
            pass
    return _DEFAULT_PORT
