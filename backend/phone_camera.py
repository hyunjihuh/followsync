"""Pair one phone to a desktop tab and forward its camera frames."""

import asyncio
from base64 import b64encode
from contextlib import suppress
from dataclasses import dataclass
from io import BytesIO
from secrets import token_urlsafe

import qrcode
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

router = APIRouter(prefix="/api/camera")
PAIRING_SECONDS = 180
MAX_FRAME_BYTES = 512 * 1024


@dataclass
class Pairing:
    desktop: WebSocket
    origin: str
    phone: WebSocket | None = None


pending: dict[str, Pairing] = {}


async def accept_same_origin(socket: WebSocket) -> str | None:
    origin = socket.headers.get("origin")
    if origin != f"https://{socket.headers.get('host')}":
        await socket.close(code=1008)
        return None
    await socket.accept()
    return origin


async def close_peer(socket: WebSocket, reason: str) -> None:
    with suppress(WebSocketDisconnect, RuntimeError, OSError):
        await socket.close(reason=reason)


@router.websocket("/desktop")
async def desktop_camera(socket: WebSocket):
    origin = await accept_same_origin(socket)
    if not origin:
        return

    token = token_urlsafe(24)
    url = f"{origin}/phone.html#{token}"
    png = BytesIO()
    qrcode.make(url).save(png, format="PNG")

    pairing = Pairing(socket, origin)
    pending[token] = pairing
    expiry = asyncio.get_running_loop().call_later(PAIRING_SECONDS, pending.pop, token, None)
    try:
        await socket.send_json({"url": url, "qr": b64encode(png.getvalue()).decode(), "expiresIn": PAIRING_SECONDS})
        if (await socket.receive())["type"] != "websocket.disconnect":
            await socket.close(code=1008)
    except (WebSocketDisconnect, OSError):
        pass
    finally:
        expiry.cancel()
        pending.pop(token, None)
        phone = pairing.phone
        pairing.phone = None
        if phone is not None:
            await close_peer(phone, "FollowSync disconnected.")


@router.websocket("/phone")
async def phone_camera(socket: WebSocket):
    origin = await accept_same_origin(socket)
    if not origin:
        return

    try:
        message = await asyncio.wait_for(socket.receive(), timeout=10)
    except TimeoutError:
        await socket.close(code=1008, reason="No pairing link was received.")
        return
    if message["type"] == "websocket.disconnect":
        return

    token = message.get("text")
    pairing = pending.get(token) if token else None
    if pairing is None or pairing.origin != origin:
        await socket.close(code=1008, reason="This pairing link expired or was already used. Scan a new QR code.")
        return

    del pending[token]
    pairing.phone = socket
    try:
        await socket.send_text("ready")
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                break
            frame = message.get("bytes")
            if not frame or len(frame) > MAX_FRAME_BYTES:
                await socket.close(code=1009, reason="Invalid camera frame.")
                break
            await pairing.desktop.send_bytes(frame)
    except (WebSocketDisconnect, RuntimeError, OSError):
        pass
    finally:
        if pairing.phone is socket:
            pairing.phone = None
            await close_peer(pairing.desktop, "Phone camera disconnected.")
