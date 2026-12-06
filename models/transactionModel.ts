import pool from '../config/db';

export interface Transaction {
  id?: number;
  order_id?: string | null;
  order_type?: string;
  payment_type?: string | null;
  payment_method?: string | null;
  customer_name?: string | null;
  customer_email?: string | null;
  customer_phone?: string | null;
  gross_amount: number;
  status: string;
  transaction_status?: string | null;
  va_number?: string | null;
  bank?: string | null;
  biller_code?: string | null;
  bill_key?: string | null;
  qr_string?: string | null;
  qr_url?: string | null;
  payment_response?: string | null;
  items_json?: string | null;
  created_at?: Date | string;
  updated_at?: Date | string;
  expired_at?: Date | string | null;
}

export interface TicketTransaction {
  id?: number;
  event_id?: number | null;
  tier_id?: number | null;
  tier_name?: string | null;
  is_quota_deducted?: number | boolean;
  user_id?: number | null;
  customer_name?: string | null;
  customer_email?: string | null;
  customer_phone?: string | null;
  quantity?: number;
  amount: number;
  status: string;
  payment_proof?: string | null;
  order_id?: string | null;
  snap_token?: string | null;
  redirect_url?: string | null;
  payment_method?: string | null;
  created_at?: Date | string;
}

export interface AuditLog {
  id?: number;
  action_performed: string;
  endpoint_target?: string | null;
  performed_by?: string | null;
  ip_address?: string | null;
  meta_info?: string | null;
  created_at?: Date | string;
}

export interface AiInsight {
  id?: number;
  user_id?: number | null;
  module_type: string;
  input_query?: string | null;
  ai_response_json?: string | null;
  created_at?: Date | string;
}

export const createTransaction = async (
  orderId: string,
  paymentType: string,
  paymentMethod: string,
  grossAmount: number,
  status: string,
  txStatus: string,
  vaNumber: string | null,
  bank: string | null,
  qrString: string | null,
  qrUrl: string | null,
  customerName: string | null,
  customerEmail: string | null,
  orderType: string,
  itemsJson: string,
  expiredAt: Date | string | null = null,
  billerCode: string | null = null,
  billKey: string | null = null,
  customerPhone: string | null = null
) => {
  try {
    const [result] = await pool.execute(
      `INSERT INTO transactions 
        (order_id, payment_type, payment_method, gross_amount, status, transaction_status, va_number, bank, qr_string, qr_url, customer_name, customer_email, customer_phone, order_type, items_json, expired_at, biller_code, bill_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        orderId,
        paymentType,
        paymentMethod,
        grossAmount,
        status,
        txStatus,
        vaNumber,
        bank,
        qrString,
        qrUrl,
        customerName,
        customerEmail,
        customerPhone,
        orderType,
        itemsJson,
        expiredAt,
        billerCode,
        billKey,
      ]
    );
    return result as any;
  } catch (err: any) {
    if (err.code === 'ER_BAD_FIELD_ERROR' || err.message?.includes('Unknown column')) {
      const [result] = await pool.execute(
        `INSERT INTO transactions 
          (order_id, payment_type, payment_method, gross_amount, status, transaction_status, va_number, bank, qr_string, qr_url, customer_name, customer_email, order_type, items_json, expired_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          paymentType,
          paymentMethod,
          grossAmount,
          status,
          txStatus,
          vaNumber,
          bank,
          qrString,
          qrUrl,
          customerName,
          customerEmail,
          orderType,
          itemsJson,
          expiredAt,
        ]
      );
      return result as any;
    }
    throw err;
  }
};

export const createTicketTransaction = async (
  eventId: number | string,
  customerName: string,
  customerEmail: string,
  quantity: number,
  amount: number,
  status: string,
  orderId: string,
  paymentMethod: string,
  tierId?: number | null,
  tierName?: string | null,
  customerPhone: string = '',
  userId: number | string | null = null
) => {
  let existing: any[] = [];
  if (orderId && customerEmail) {
    const [rows]: any = await pool.execute(
      `SELECT id, status, COALESCE(is_quota_deducted, 0) AS is_quota_deducted FROM ticket_transactions
       WHERE order_id = ?
          OR (customer_email = ? AND event_id = ? AND status IN ('Menunggu Pembayaran', 'Lunas', 'pending', 'paid') AND created_at >= NOW() - INTERVAL 30 SECOND)
       ORDER BY id DESC LIMIT 1`,
      [orderId, customerEmail, eventId]
    );
    existing = rows || [];
  } else if (orderId) {
    const [rows]: any = await pool.execute(
      'SELECT id, status, COALESCE(is_quota_deducted, 0) AS is_quota_deducted FROM ticket_transactions WHERE order_id = ? LIMIT 1',
      [orderId]
    );
    existing = rows || [];
  }

  if (existing.length > 0) {
    const existingRow = existing[0];
    const nextStatus = existingRow.status === 'Lunas' || existingRow.status === 'paid' ? existingRow.status : status;
    await pool.execute(
      `UPDATE ticket_transactions
       SET user_id = COALESCE(user_id, ?), customer_name = ?, customer_email = ?, customer_phone = ?, quantity = ?, amount = ?, status = ?, order_id = ?, payment_method = ?, tier_id = COALESCE(tier_id, ?), tier_name = COALESCE(tier_name, ?)
       WHERE id = ?`,
      [
        userId || null,
        customerName,
        customerEmail,
        customerPhone,
        quantity,
        amount,
        nextStatus,
        orderId,
        paymentMethod,
        tierId || null,
        tierName || null,
        existingRow.id,
      ]
    );
    return {
      affectedRows: 1,
      insertId: existingRow.id,
      alreadyExists: true,
      isQuotaDeducted: Number(existingRow.is_quota_deducted) === 1,
    };
  }

  const [result] = await pool.execute(
    `INSERT INTO ticket_transactions
      (user_id, event_id, customer_name, customer_email, customer_phone, quantity, amount, status, order_id, payment_method, tier_id, tier_name, is_quota_deducted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      userId || null,
      eventId,
      customerName,
      customerEmail,
      customerPhone,
      quantity,
      amount,
      status,
      orderId,
      paymentMethod,
      tierId || null,
      tierName || null,
    ]
  );
  return { ...(result as any), alreadyExists: false, isQuotaDeducted: false };
};

export const updateTransactionSettlement = async (statusResponse: any, orderId: any) => {
  const [result] = await pool.execute(
    `UPDATE transactions SET status = 'paid', transaction_status = 'settlement', payment_response = ?, updated_at = NOW() WHERE order_id = ?`,
    [JSON.stringify(statusResponse), orderId]
  );
  return result as any;
};

export const updateTicketTransactionPaid = async (orderId: any) => {
  const [result] = await pool.execute(
    `UPDATE ticket_transactions SET status = 'Lunas' WHERE order_id = ?`,
    [orderId]
  );
  return result as any;
};

export const getTransactionByOrderId = async (orderId: any) => {
  const [rows] = await pool.execute(
    'SELECT * FROM transactions WHERE order_id = ? LIMIT 1',
    [orderId]
  );
  return rows as Transaction[];
};

export const updateTransactionStatus = async (
  orderStatus: string,
  txStatus: string,
  statusResponse: any,
  orderId: any
) => {
  const [result] = await pool.execute(
    `UPDATE transactions SET status = ?, transaction_status = ?, payment_response = ?, updated_at = NOW() WHERE order_id = ?`,
    [orderStatus, txStatus, JSON.stringify(statusResponse), orderId]
  );
  return result as any;
};

export const updateTicketTransactionStatus = async (ticketStatus: string, orderId: any) => {
  const [result] = await pool.execute(
    `UPDATE ticket_transactions SET status = ? WHERE order_id = ?`,
    [ticketStatus, orderId]
  );
  return result as any;
};

export const getTicketTransactionByOrderId = async (orderId: any) => {
  const [rows] = await pool.execute(
    'SELECT id, user_id, order_id, event_id, quantity, tier_id, tier_name, status, payment_method, COALESCE(is_quota_deducted, 0) AS is_quota_deducted, amount, customer_email, customer_name, customer_phone, created_at FROM ticket_transactions WHERE order_id = ? LIMIT 1',
    [orderId]
  );
  return rows as TicketTransaction[];
};

export const updateTicketTransactionProof = async (url: string, entityId: number | string) => {
  const [result] = await pool.execute(
    'UPDATE ticket_transactions SET payment_proof = ? WHERE id = ?',
    [url, entityId]
  );
  return result as any;
};

export const createAuditLog = async (
  actionPerformed: string,
  endpointTarget: string | null = null,
  performedBy: string | null = null,
  metaInfo: string | null = null
) => {
  const [result] = await pool.execute(
    'INSERT INTO audit_logs (action_performed, endpoint_target, performed_by, meta_info) VALUES (?, ?, ?, ?)',
    [actionPerformed, endpointTarget, performedBy, metaInfo]
  );
  return result as any;
};

export const createAiInsight = async (
  userId: number | string | null,
  moduleType: string,
  inputQuery: string,
  aiResponseJson: string
) => {
  const [result] = await pool.execute(
    `INSERT INTO ai_insights (user_id, module_type, input_query, ai_response_json)
     VALUES (?, ?, ?, ?)`,
    [userId, moduleType, inputQuery, aiResponseJson]
  );
  return result as any;
};
