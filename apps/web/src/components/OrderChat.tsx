"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useUser } from "@/context/UserContext";
import {
  canAccessOrderChat,
  isOwnChatMessage,
  sendChatMedia,
  sendChatMessage,
  subscribeChatMessages,
} from "@/lib/chat";
import { isChatActive } from "@/lib/constants";
import { fetchOrder } from "@/lib/orders";
import { notifyOrderEvent } from "@/lib/notify-push";
import type { ChatMessage, Order } from "@/lib/types";

interface OrderChatProps {
  orderId: string;
  backHref?: string;
}

function formatMessageTime(date: Date): string {
  return date.toLocaleTimeString("en-HK", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function OrderChat({ orderId, backHref }: OrderChatProps) {
  const { user } = useUser();
  const [order, setOrder] = useState<Order | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [sendingText, setSendingText] = useState(false);
  const [sendingPhoto, setSendingPhoto] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void fetchOrder(orderId).then(setOrder);
  }, [orderId]);

  useEffect(() => {
    const unsub = subscribeChatMessages(orderId, setMessages);
    return unsub;
  }, [orderId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  if (!user) return null;

  // Admin access is handled on OrderChatPanel; this page is customer/runner deep links.
  if (order && !canAccessOrderChat(order, user)) {
    return (
      <div className="rounded-2xl bg-red-50 px-4 py-6 text-center text-sm text-red-700">
        You don&apos;t have access to this chat.
        {backHref && (
          <Link href={backHref} className="mt-3 block text-fusion-red underline">
            Go back
          </Link>
        )}
      </div>
    );
  }

  const senderId = user.uid;
  if (!senderId) return null;

  const chatOpen = !order || isChatActive(order);

  async function handleSend(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || !senderId || !chatOpen || sendingText) return;
    setSendingText(true);
    setError("");
    try {
      await sendChatMessage(orderId, senderId, user!.fullName, text);
      notifyOrderEvent(orderId, "chat", text);
      setText("");
    } catch {
      setError("Failed to send message.");
    } finally {
      setSendingText(false);
    }
  }

  async function handlePhoto(file: File | null) {
    if (!file || !senderId || !chatOpen || sendingPhoto) return;
    setSendingPhoto(true);
    setError("");
    try {
      await sendChatMedia({
        orderId,
        senderId,
        senderName: user!.fullName || "You",
        file,
        fileName: file.name || "chat.jpg",
        contentType: file.type || "image/jpeg",
        mediaType: file.type.startsWith("video/") ? "video" : "image",
      });
      notifyOrderEvent(orderId, "chat", "Sent a photo");
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      setError(detail || "Could not send that photo.");
    } finally {
      setSendingPhoto(false);
    }
  }

  return (
    <div className="flex h-[calc(100vh-8rem)] flex-col rounded-2xl border border-gray-100 bg-white shadow-sm md:h-[520px]">
      <div className="border-b border-gray-100 px-4 py-3">
        <p className="text-sm font-semibold text-gray-900">Order Chat</p>
        <p className="text-xs text-gray-500">{orderId}</p>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
        {messages.length === 0 ? (
          <p className="text-center text-sm text-gray-400">
            No messages yet. Say hi to coordinate delivery.
          </p>
        ) : (
          messages.map((msg) => {
            const isMine = isOwnChatMessage(msg, user);
            return (
              <div
                key={msg.id}
                className={`flex ${isMine ? "justify-end" : "justify-start"}`}
              >
                <div
                  className="max-w-[80%] rounded-2xl px-3 py-2"
                  style={{
                    backgroundColor: isMine ? "#FDB927" : "#2a2a2a",
                    color: isMine ? "#111827" : "#ffffff",
                  }}
                >
                  <p className="text-[10px] font-medium opacity-80">
                    {msg.senderName} · {formatMessageTime(msg.timestamp)}
                  </p>
                  {msg.imageUrl && msg.mediaType !== "video" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={msg.imageUrl}
                      alt=""
                      className="mt-1 max-h-48 rounded-xl object-cover"
                    />
                  ) : null}
                  {msg.mediaType === "video" && msg.imageUrl ? (
                    <a
                      href={msg.imageUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1 block text-sm underline"
                    >
                      Play video
                    </a>
                  ) : null}
                  {msg.message &&
                  msg.message !== "Photo" &&
                  msg.message !== "Video" ? (
                    <p className="mt-0.5 text-sm">{msg.message}</p>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
        <div ref={bottomRef} />
      </div>

      {!chatOpen ? (
        <p className="border-t border-gray-100 px-4 py-3 text-center text-sm text-gray-600">
          Chat closed 8 hours after delivery.
        </p>
      ) : (
        <form
          onSubmit={handleSend}
          className="border-t border-gray-100 p-3"
        >
          {error && (
            <p className="mb-2 text-xs text-red-600">{error}</p>
          )}
          <div className="flex gap-2">
            <input
              ref={fileRef}
              type="file"
              accept="image/*,video/*"
              className="hidden"
              onChange={(e) => {
                void handlePhoto(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={sendingPhoto}
              onClick={() => fileRef.current?.click()}
              className="rounded-xl border border-gray-200 px-3 py-2.5 text-sm font-semibold text-gray-700 disabled:opacity-50"
            >
              {sendingPhoto ? "…" : "Photo"}
            </button>
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Type a message…"
              disabled={sendingText}
              className="flex-1 rounded-xl border border-gray-200 px-3 py-2.5 text-sm focus:border-fusion-red focus:outline-none focus:ring-2 focus:ring-fusion-red/20 disabled:opacity-60"
            />
            <button
              type="submit"
              disabled={sendingText || !text.trim()}
              className="rounded-xl bg-fusion-red px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50"
            >
              {sendingText ? "…" : "Send"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
