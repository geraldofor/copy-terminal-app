import { getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  MutationCtx,
  QueryCtx,
} from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { getPack, getPlan, packPrice } from "./packs";
import { ROLES } from "./schema";

/**
 * Manual payment flow (bridge while automated gateways are being approved).
 *
 * Flow: the customer picks a pack/subscription → a pending order is created
 * with a human reference code → the order screen shows the admin's PayPal
 * email, the USD amount and the reference (each with a copy button) → the
 * customer pays via PayPal ("Goods and Services", reference in the note)
 * and taps "I have paid" → the order becomes `awaiting_verification` and
 * the admin badge highlights it → after checking PayPal, the admin
 * confirms in one click → credits are granted automatically and the
 * customer's UI updates in real time (Convex reactivity).
 *
 * The PayPal email and extra instructions shown to the customer are
 * editable by the admin (stored in the `settings` table under
 * `manualPaymentInstructions`) and fall back to env vars when not
 * configured. Legacy `paymentUrl` values keep working for old setups.
 */

const SETTINGS_KEY = "manualPaymentInstructions";

type SerializedOrder = {
  _id: string;
  createdAt: number;
  itemType: "pack" | "subscription";
  itemId: string;
  itemName: string;
  credits: number;
  amount: number;
  currency: string;
  reference: string;
  status: "pending" | "awaiting_verification" | "confirmed" | "cancelled";
};

function serialize(order: Doc<"manualOrders">): SerializedOrder {
  return {
    _id: order._id,
    createdAt: order._creationTime,
    itemType: order.itemType,
    itemId: order.itemId,
    itemName: order.itemName,
    credits: order.credits,
    amount: order.amount,
    currency: order.currency,
    reference: order.reference,
    status: order.status,
  };
}

/** Human reference code, e.g. CF-AB12CD. Not security-critical. */
function makeReference(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `CF-${code}`;
}

/** Throws unless the caller is a signed-in user with the admin role. */
async function requireAdmin(ctx: MutationCtx | QueryCtx) {
  const userId = await getAuthUserId(ctx);
  if (userId === null) {
    throw new ConvexError("Sessão expirada. Entre novamente para continuar.");
  }
  const user = await ctx.db.get(userId);
  if (user === null || user.role !== ROLES.ADMIN) {
    throw new ConvexError("Acesso restrito a administradores.");
  }
  return user;
}

/* ------------------------------------------------------------------ */
/* Payment instructions (admin-editable, shown on the order screen)    */
/* ------------------------------------------------------------------ */

/** Current payment info (settings doc wins, env var as fallback). */
export const getManualPaymentInfo = query({
  args: {},
  handler: async (ctx) => {
    const doc = await ctx.db
      .query("settings")
      .withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY))
      .first();
    const value = doc?.value as
      | { instructions?: string; paymentUrl?: string; paypalEmail?: string }
      | undefined;
    return {
      instructions:
        value?.instructions ??
        process.env.MANUAL_PAYMENT_INSTRUCTIONS ??
        "",
      paymentUrl:
        value?.paymentUrl ?? process.env.MANUAL_PAYMENT_URL ?? "",
      paypalEmail:
        value?.paypalEmail ?? process.env.MANUAL_PAYPAL_EMAIL ?? "",
    };
  },
});

/**
 * Save the PayPal email + instructions shown to customers. Admin only.
 * Omitted fields keep their previously stored value, so older clients
 * (and legacy paymentUrl setups) are not wiped by a partial save.
 */
export const saveManualPaymentInfo = mutation({
  args: {
    instructions: v.string(),
    paymentUrl: v.optional(v.string()),
    paypalEmail: v.optional(v.string()),
  },
  handler: async (ctx, { instructions, paymentUrl, paypalEmail }) => {
    await requireAdmin(ctx);
    const doc = await ctx.db
      .query("settings")
      .withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY))
      .first();
    const previous = (doc?.value ?? {}) as {
      paymentUrl?: string;
      paypalEmail?: string;
    };
    const value = {
      instructions,
      paymentUrl: paymentUrl ?? previous.paymentUrl ?? "",
      paypalEmail: (paypalEmail ?? previous.paypalEmail ?? "").trim(),
    };
    if (doc) {
      await ctx.db.patch(doc._id, { value });
    } else {
      await ctx.db.insert("settings", { key: SETTINGS_KEY, value });
    }
    return { ok: true };
  },
});

/* ------------------------------------------------------------------ */
/* Customer side                                                       */
/* ------------------------------------------------------------------ */

/** Create a pending manual order for a pack or a subscription month. */
export const createManualOrder = mutation({
  args: {
    itemType: v.union(v.literal("pack"), v.literal("subscription")),
    itemId: v.string(),
    currency: v.optional(v.union(v.literal("BRL"), v.literal("USD"))),
  },
  handler: async (ctx, { itemType, itemId, currency }) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) {
      throw new ConvexError("Sessão expirada. Entre novamente para continuar.");
    }
    const user = await ctx.db.get(userId);
    if (user === null) {
      throw new ConvexError("Usuário não encontrado.");
    }

    let credits: number;
    let amount: number;
    let currencyCode: "BRL" | "USD" = currency ?? "USD";
    let itemName: string;

    if (itemType === "pack") {
      const pack = getPack(itemId);
      if (pack === null) {
        throw new ConvexError("Pacote inválido.");
      }
      credits = pack.credits;
      amount = packPrice(pack, currencyCode);
      itemName = `pack:${pack.id}`;
    } else {
      const plan = getPlan(itemId);
      if (plan === null || plan.priceUSD <= 0) {
        throw new ConvexError("Plano inválido.");
      }
      credits = plan.credits;
      currencyCode = "USD";
      amount = plan.priceUSD;
      itemName = `plan:${plan.id}`;
    }

    // Avoid duplicate open orders for the same item (idempotent).
    const existing = await ctx.db
      .query("manualOrders")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .filter((q) =>
        q.and(
          q.or(
            q.eq(q.field("status"), "pending"),
            q.eq(q.field("status"), "awaiting_verification"),
          ),
          q.eq(q.field("itemType"), itemType),
          q.eq(q.field("itemId"), itemId),
        ),
      )
      .first();
    if (existing) {
      return { order: serialize(existing) };
    }

    const orderId = await ctx.db.insert("manualOrders", {
      userId,
      userEmail: user.email,
      itemType,
      itemId,
      itemName,
      credits,
      amount,
      currency: currencyCode,
      reference: makeReference(),
      status: "pending",
    });
    const order = await ctx.db.get(orderId);
    if (order === null) {
      throw new ConvexError("Não foi possível criar o pedido.");
    }
    return { order: serialize(order) };
  },
});

/** The signed-in user's manual orders, newest first. */
export const getMyOrders = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) return [];
    const orders = await ctx.db
      .query("manualOrders")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    return orders.map(serialize).sort((a, b) => b.createdAt - a.createdAt);
  },
});

/** Cancel one of your own pending orders. */
export const cancelMyOrder = mutation({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) {
      throw new ConvexError("Sessão expirada. Entre novamente para continuar.");
    }
    const order = await ctx.db.get(orderId);
    if (order === null || order.userId !== userId) {
      throw new ConvexError("Pedido não encontrado.");
    }
    if (order.status !== "pending") {
      throw new ConvexError("Este pedido não pode mais ser cancelado.");
    }
    await ctx.db.patch(orderId, { status: "cancelled", cancelledAt: Date.now() });
    return { ok: true };
  },
});

/**
 * Customer marks "I have paid": pending → awaiting_verification.
 * Only the order owner, only from pending. The admin then checks PayPal
 * and confirms (or cancels) from the admin panel.
 */
export const markOrderPaid = mutation({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) {
      throw new ConvexError("Sessão expirada. Entre novamente para continuar.");
    }
    const order = await ctx.db.get(orderId);
    if (order === null || order.userId !== userId) {
      throw new ConvexError("Pedido não encontrado.");
    }
    if (order.status !== "pending") {
      throw new ConvexError("Este pedido não está aguardando pagamento.");
    }
    await ctx.db.patch(orderId, {
      status: "awaiting_verification",
      paidMarkedAt: Date.now(),
    });
    // Alert the admin by email (best-effort; never blocks the customer).
    // Only reachable on the pending → awaiting_verification transition,
    // and notifyAdminOrderAwaiting dedupes via adminNotifiedAt, so
    // tapping "I have paid" again cannot send a second email.
    await ctx.scheduler.runAfter(
      0,
      internal.manualPayments.notifyAdminOrderAwaiting,
      { orderId },
    );
    return { ok: true };
  },
});

/* ------------------------------------------------------------------ */
/* Admin side                                                          */
/* ------------------------------------------------------------------ */

/**
 * Number of orders awaiting verification (customer says they paid) — the
 * ones that need the admin to check PayPal and approve. Null for
 * non-admins (safe to subscribe).
 */
export const listPendingOrders = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) return null;
    const user = await ctx.db.get(userId);
    if (user === null || user.role !== ROLES.ADMIN) return null;
    const orders = await ctx.db
      .query("manualOrders")
      .withIndex("by_status", (q) => q.eq("status", "awaiting_verification"))
      .collect();
    return orders.length;
  },
});

/** Every manual order with the customer's email. Null for non-admins. */
export const listOrders = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (userId === null) return null;
    const user = await ctx.db.get(userId);
    if (user === null || user.role !== ROLES.ADMIN) return null;
    const orders = await ctx.db.query("manualOrders").collect();
    return orders
      .map((order) => ({
        ...serialize(order),
        userEmail: order.userEmail ?? null,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  },
});

/** Confirm a payment (pending or awaiting verification) and grant credits. Admin only. */
export const confirmOrder = mutation({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    const admin = await requireAdmin(ctx);
    const order = await ctx.db.get(orderId);
    if (order === null) {
      throw new ConvexError("Pedido não encontrado.");
    }
    if (order.status !== "pending" && order.status !== "awaiting_verification") {
      throw new ConvexError("Este pedido não está mais pendente.");
    }
    await ctx.runMutation(internal.usage.grantCredits, {
      userId: order.userId,
      amount: order.credits,
    });
    await ctx.db.patch(orderId, {
      status: "confirmed",
      confirmedAt: Date.now(),
      confirmedBy: admin._id,
    });
    return { ok: true, credits: order.credits };
  },
});

/** Cancel an open order without granting credits. Admin only. */
export const cancelOrder = mutation({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    await requireAdmin(ctx);
    const order = await ctx.db.get(orderId);
    if (order === null) {
      throw new ConvexError("Pedido não encontrado.");
    }
    if (order.status !== "pending" && order.status !== "awaiting_verification") {
      throw new ConvexError("Este pedido não está mais pendente.");
    }
    await ctx.db.patch(orderId, { status: "cancelled", cancelledAt: Date.now() });
    return { ok: true };
  },
});

/* ------------------------------------------------------------------ */
/* Admin email alert: order awaiting approval                          */
/* ------------------------------------------------------------------ */

/**
 * When a customer marks "I have paid", email the admin so a paid order
 * never sits invisible in the panel (e.g. Pix payments, which produce
 * no PayPal email). This only notifies — approval stays manual, in the
 * admin panel, after checking the payment.
 *
 * Provider: Resend (free tier is plenty for order alerts), called over
 * plain HTTPS so no new dependency is needed. Configuration (Convex
 * dashboard → Settings → Environment Variables):
 *   RESEND_API_KEY            required to actually send
 *   ADMIN_NOTIFICATION_EMAIL  optional; falls back to the PayPal email
 *                             configured in the admin panel / env
 *   EMAIL_FROM                optional; defaults to Resend's shared
 *                             onboarding sender (works without a domain,
 *                             but Resend only delivers it to the account
 *                             owner's own email — fine for admin alerts)
 *   SITE_URL                  optional; defaults to the production site
 *
 * Without RESEND_API_KEY (or if sending fails) this logs and returns
 * quietly: the order flow is never affected.
 */

const DEFAULT_SITE_URL = "https://copy-terminal.netlify.app";

/** Order + admin destination for the alert. Internal use only. */
export const getOrderForAdminAlert = internalQuery({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    const order = await ctx.db.get(orderId);
    if (order === null) return null;
    const doc = await ctx.db
      .query("settings")
      .withIndex("by_key", (q) => q.eq("key", SETTINGS_KEY))
      .first();
    const value = doc?.value as { paypalEmail?: string } | undefined;
    return {
      reference: order.reference,
      itemName: order.itemName,
      itemType: order.itemType,
      credits: order.credits,
      amount: order.amount,
      currency: order.currency,
      userEmail: order.userEmail ?? null,
      status: order.status,
      adminNotifiedAt: order.adminNotifiedAt ?? null,
      configuredPaypalEmail: value?.paypalEmail ?? "",
    };
  },
});

/** Stamp the order as alerted so the admin is never emailed twice. */
export const markAdminNotified = internalMutation({
  args: { orderId: v.id("manualOrders") },
  handler: async (ctx, { orderId }) => {
    const order = await ctx.db.get(orderId);
    if (order === null || order.adminNotifiedAt) return { ok: false };
    await ctx.db.patch(orderId, { adminNotifiedAt: Date.now() });
    return { ok: true };
  },
});

/** Send the "order awaiting approval" email to the admin. Best-effort. */
export const notifyAdminOrderAwaiting = internalAction({
  args: { orderId: v.id("manualOrders") },
  handler: async (
    ctx,
    { orderId },
  ): Promise<{ sent: boolean; reason?: string }> => {
    const order: {
      reference: string;
      itemName: string;
      credits: number;
      amount: number;
      currency: string;
      userEmail: string | null;
      status: string;
      adminNotifiedAt: number | null;
      configuredPaypalEmail: string;
    } | null = await ctx.runQuery(
      internal.manualPayments.getOrderForAdminAlert,
      { orderId },
    );
    if (order === null || order.status !== "awaiting_verification") {
      return { sent: false, reason: "order-not-awaiting" };
    }
    if (order.adminNotifiedAt) {
      return { sent: false, reason: "already-notified" };
    }

    const adminEmail = (
      process.env.ADMIN_NOTIFICATION_EMAIL ||
      order.configuredPaypalEmail ||
      process.env.MANUAL_PAYPAL_EMAIL ||
      ""
    ).trim();
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey || !adminEmail) {
      console.log(
        `[admin-alert] Pedido ${order.reference} aguardando aprovação, ` +
          `mas o aviso por e-mail não está configurado ` +
          `(RESEND_API_KEY ${apiKey ? "ok" : "ausente"}, ` +
          `e-mail do admin ${adminEmail ? "ok" : "ausente"}).`,
      );
      return { sent: false, reason: "not-configured" };
    }

    const siteUrl = (process.env.SITE_URL || DEFAULT_SITE_URL).replace(
      /\/$/,
      "",
    );
    const amount = order.amount.toLocaleString("pt-BR", {
      style: "currency",
      currency: order.currency,
    });
    const subject =
      `[CopyForge] Pedido ${order.reference} aguardando aprovação — ${amount}`;
    const text = [
      `Um cliente marcou "já paguei" no CopyForge e o pedido está aguardando sua aprovação.`,
      ``,
      `Pedido: ${order.reference}`,
      `Item: ${order.itemName} (${order.credits} créditos)`,
      `Valor: ${amount}`,
      `Cliente: ${order.userEmail ?? "(sem e-mail registrado)"}`,
      ``,
      `Confira o pagamento (PayPal/Pix) e aprove ou cancele no painel:`,
      `${siteUrl}/admin`,
      ``,
      `Nada foi aprovado automaticamente — a liberação dos créditos continua manual, após a sua conferência.`,
    ].join("\n");

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from:
            process.env.EMAIL_FROM ||
            "CopyForge <onboarding@resend.dev>",
          to: [adminEmail],
          subject,
          text,
        }),
      });
      if (!response.ok) {
        console.error(
          `[admin-alert] Resend recusou o aviso do pedido ${order.reference}: ` +
            `HTTP ${response.status}`,
        );
        return { sent: false, reason: `resend-http-${response.status}` };
      }
    } catch (error) {
      console.error(
        `[admin-alert] Falha ao enviar aviso do pedido ${order.reference}:`,
        error,
      );
      return { sent: false, reason: "send-failed" };
    }

    await ctx.runMutation(internal.manualPayments.markAdminNotified, {
      orderId,
    });
    return { sent: true };
  },
});
