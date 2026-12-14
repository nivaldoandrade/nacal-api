import { IPaymentGateway } from '@application/contracts/IPaymentGateway';
import { Subscription } from '@application/entities/Subscription';
import { BillingError } from '@application/errors/application/BillingError';
import { Injectable } from '@kernel/decorators/Injectable';
import { AppConfig } from '@shared/config/AppConfig';
import { logger } from '@shared/logger/logger';
import { isFetchFailure } from '@shared/utils/isFetchFailure';
import { DEFAULT_TIME_ZONE } from '@shared/utils/timeZone';

@Injectable()
export class AsaasPaymentGateway extends IPaymentGateway {
  static readonly REVERSAL_EVENT_KINDS: Record<AsaasPaymentGateway.ReversalEvent, IPaymentGateway.ReversalKind> = {
    PAYMENT_REFUNDED: 'REFUNDED',
    PAYMENT_PARTIALLY_REFUNDED: 'PARTIALLY_REFUNDED',
    PAYMENT_CHARGEBACK_REQUESTED: 'CHARGEBACK_REQUESTED',
    PAYMENT_CHARGEBACK_DISPUTE: 'CHARGEBACK_DISPUTE',
    PAYMENT_AWAITING_CHARGEBACK_REVERSAL: 'CHARGEBACK_REVERSAL_PENDING',
  };

  constructor(private readonly config: AppConfig) {
    super();
  }

  async createCustomer({ accountId, email, name }: IPaymentGateway.CreateCustomerInput): Promise<{ customerId: string; }> {
    const response = await this.request<AsaasPaymentGateway.RequestCustomersResponse>('/v3/customers', {
      method: 'POST',
      body: {
        name,
        email,
        externalReference: accountId,
      },
    });

    return {
      customerId: response.id,
    };

  }

  async createCheckout({
    accountId,
    plan,
    returnUrl,
  }: IPaymentGateway.CreateCheckoutInput): Promise<{ checkoutUrl: string; expiresAt: string; checkoutId: string; }> {
    const planInfo = Subscription.Plan[plan];
    const isRecurrent = planInfo.cycle === 'MONTHLY';

    const minutesToExpire = 60;

    const response = await this.request<AsaasPaymentGateway.RequestCheckoutResponse>('/v3/checkouts', {
      method: 'POST',
      body: {
        billingTypes: isRecurrent ? ['CREDIT_CARD'] : ['PIX', 'CREDIT_CARD'],
        chargeTypes: isRecurrent ? ['RECURRENT'] : ['DETACHED'],
        ...(isRecurrent && {
          subscription: {
            cycle: planInfo.cycle,
            nextDueDate: new Date().toISOString().slice(0, 10),
          },
        }),
        externalReference: `${accountId}#${plan}`,
        callback: {
          successUrl: returnUrl,
          cancelUrl: returnUrl,
          expiredUrl: returnUrl,
        },
        minutesToExpire,
        items: [{
          name: 'NaCal Pro',
          quantity: 1,
          value: planInfo.priceCents / 100,
        }],
      },
    });

    return {
      checkoutId: response.id,
      checkoutUrl: response.link,
      expiresAt: new Date(Date.now() + minutesToExpire * 60_000).toISOString(),
    };

  }

  async cancelSubscription({ subscriptionRef }: AsaasPaymentGateway.CancelSubscriptionParams): Promise<void> {
    await this.request(`/v3/subscriptions/${subscriptionRef}`, { method: 'DELETE' });
  }

  async findOpenSubscriptionPayment({ subscriptionRef }: AsaasPaymentGateway.FindOpenSubscriptionPaymentParams): Promise<IPaymentGateway.OpenPayment | null> {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIME_ZONE }).format(new Date());

    for (const status of ['OVERDUE', 'PENDING']) {
      const query = new URLSearchParams({ status, limit: '100' });

      const response = await this.request<AsaasPaymentGateway.ListPaymentsResponse>(
        `/v3/subscriptions/${subscriptionRef}/payments?${query}`,
      );

      const [latest] = response.data
        .filter((payment) => !payment.deleted && payment.invoiceUrl && payment.dueDate <= today)
        .sort((a, b) => b.dueDate.localeCompare(a.dueDate));

      if (latest?.invoiceUrl) {
        return {
          paymentId: latest.id,
          invoiceUrl: latest.invoiceUrl,
          dueDate: latest.dueDate,
        };
      }
    }

    return null;
  }

  async listPaidPayments({ dueDateFrom }: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.PaidPayment[]> {
    const payments: IPaymentGateway.PaidPayment[] = [];

    for (const status of ['CONFIRMED', 'RECEIVED']) {
      payments.push(...await this.listPaymentsByStatus(status, dueDateFrom));
    }

    return payments;
  }

  async listReversedPayments({ dueDateFrom }: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.ReversedPayment[]> {
    const statusKinds: Array<[string, IPaymentGateway.ReversalKind]> = [
      ['REFUNDED', 'REFUNDED'],
      ['CHARGEBACK_REQUESTED', 'CHARGEBACK_REQUESTED'],
      ['CHARGEBACK_DISPUTE', 'CHARGEBACK_REQUESTED'],
    ];
    const payments: IPaymentGateway.ReversedPayment[] = [];

    for (const [status, kind] of statusKinds) {
      const statusPayments = await this.listPaymentsByStatus(status, dueDateFrom);

      payments.push(...statusPayments.map((payment) => ({ ...payment, kind })));
    }

    return payments;
  }

  async listUnpaidSubscriptionPayments({ dueDateFrom }: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.PaidPayment[]> {
    const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIME_ZONE })
      .format(new Date(Date.now() - 86_400_000));
    const payments: IPaymentGateway.PaidPayment[] = [];

    for (const status of ['PENDING', 'OVERDUE']) {
      const statusPayments = await this.listPaymentsByStatus(status, dueDateFrom, {
        billingType: 'CREDIT_CARD',
        'dueDate[le]': yesterday,
      });

      payments.push(...statusPayments.filter((payment) => payment.subscriptionRef));
    }

    return payments;
  }

  async parseWebhook(headers: Record<string, string | undefined>, rawBody: string): Promise<IPaymentGateway.BillingEvent | null> {
    if (headers['asaas-access-token'] !== this.config.billing.asaas.webhookToken) {
      throw new BillingError('Invalid webhook token.');
    }

    const payload = JSON.parse(rawBody) as AsaasPaymentGateway.WebhookPayload;

    const base = {
      eventId: payload.id,
      gatewayEvent: payload.event,
      externalReference:
        payload.payment?.externalReference
        ?? payload.checkout?.externalReference
        ?? payload.subscription?.externalReference,
    };

    switch (payload.event) {
      case 'CHECKOUT_PAID':
        return { ...base, type: 'CHECKOUT_PAID', checkoutId: payload.checkout?.id ?? '' };
      case 'CHECKOUT_CANCELED':
        return { ...base, type: 'CHECKOUT_CANCELED', checkoutId: payload.checkout?.id ?? '' };
      case 'CHECKOUT_EXPIRED':
        return { ...base, type: 'CHECKOUT_EXPIRED', checkoutId: payload.checkout?.id ?? '' };
      case 'PAYMENT_CREATED':
        return { ...base, type: 'PAYMENT_CREATED', paymentId: payload.payment?.id ?? '', subscriptionRef: payload.payment?.subscription, checkoutSession: payload.payment?.checkoutSession };
      case 'PAYMENT_CONFIRMED':
      case 'PAYMENT_RECEIVED':
        return {
          ...base,
          type: 'PAYMENT_SUCCEEDED',
          paymentId: payload.payment?.id ?? '',
          subscriptionRef: payload.payment?.subscription,
          checkoutSession: payload.payment?.checkoutSession,
          dueDate: payload.payment?.dueDate ?? '',
          amount: payload.payment?.value ?? 0,
        };
      case 'PAYMENT_REFUNDED':
      case 'PAYMENT_PARTIALLY_REFUNDED':
      case 'PAYMENT_CHARGEBACK_REQUESTED':
      case 'PAYMENT_CHARGEBACK_DISPUTE':
      case 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL':
        return {
          ...base,
          type: 'PAYMENT_REVERSED',
          kind: AsaasPaymentGateway.REVERSAL_EVENT_KINDS[payload.event],
          paymentId: payload.payment?.id ?? '',
          subscriptionRef: payload.payment?.subscription,
          checkoutSession: payload.payment?.checkoutSession,
          dueDate: payload.payment?.dueDate ?? '',
          amount: payload.payment?.value ?? 0,
        };
      case 'PAYMENT_OVERDUE':
      case 'PAYMENT_CREDIT_CARD_CAPTURE_REFUSED':
        return { ...base, type: 'PAYMENT_OVERDUE', paymentId: payload.payment?.id ?? '', subscriptionRef: payload.payment?.subscription, checkoutSession: payload.payment?.checkoutSession, dueDate: payload.payment?.dueDate };
      case 'SUBSCRIPTION_CANCELED':
      case 'SUBSCRIPTION_DELETED':
        return { ...base, type: 'SUBSCRIPTION_CANCELED', subscriptionRef: payload.subscription?.id };
      default:
        logger.info('asaas webhook ignored', { gatewayEvent: payload.event, eventId: payload.id });
        return null;
    }
  }

  private async listPaymentsByStatus(
    status: string,
    dueDateFrom: string,
    extraParams: Record<string, string> = {},
  ): Promise<IPaymentGateway.PaidPayment[]> {
    const limit = 100;
    const payments: IPaymentGateway.PaidPayment[] = [];
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const query = new URLSearchParams({
        status,
        'dueDate[ge]': dueDateFrom,
        ...extraParams,
        offset: String(offset),
        limit: String(limit),
      });

      const response = await this.request<AsaasPaymentGateway.ListPaymentsResponse>(`/v3/payments?${query}`);

      for (const payment of response.data) {
        if (payment.deleted) {
          continue;
        }

        payments.push({
          paymentId: payment.id,
          subscriptionRef: payment.subscription ?? undefined,
          checkoutSession: payment.checkoutSession ?? undefined,
          externalReference: payment.externalReference ?? undefined,
          dueDate: payment.dueDate,
          amount: payment.value,
        });
      }

      hasMore = response.hasMore;
      offset += limit;
    }

    return payments;
  }

  private async request<T>(path: string, init?: AsaasPaymentGateway.RequestInit): Promise<T> {
    try {
      return await this.send<T>(path, init);
    } catch (error) {
      if (isFetchFailure(error)) {
        logger.error('asaas request failed', { method: init?.method ?? 'GET', path, error });
        throw new BillingError('Asaas request timed out or failed.');
      }

      throw error;
    }
  }

  private async send<T>(path: string, init?: AsaasPaymentGateway.RequestInit): Promise<T> {
    const response = await fetch(`${this.config.billing.asaas.baseUrl}${path}`, {
      ...init,
      headers: {
        access_token: this.config.billing.asaas.apiKey,
        'Content-Type': 'application/json',
        ...init?.headers,
      },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const erroBody = (await response.json().catch(() => null)) as {
        errors?: Array<{ code?: string; description?: string }>
      };

      throw new BillingError(erroBody?.errors?.[0]?.description);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  }
}

export namespace AsaasPaymentGateway {
  export type RequestInit = Omit<globalThis.RequestInit, 'body'> & { body?: unknown };

  export type RequestCustomersResponse = {
    id: string;
  };

  export type RequestCheckoutResponse = {
    id: string;
    link: string;
    status: string;
  }

  export type CancelSubscriptionParams = {
    subscriptionRef: string;
  }

  export type FindOpenSubscriptionPaymentParams = {
    subscriptionRef: string;
  }

  export type ListPaymentsResponse = {
    hasMore: boolean;
    data: Array<{
      id: string;
      dueDate: string;
      value: number;
      deleted?: boolean;
      invoiceUrl?: string | null;
      subscription?: string | null;
      checkoutSession?: string | null;
      externalReference?: string | null;
    }>;
  };

  export type ReversalEvent =
    | 'PAYMENT_REFUNDED'
    | 'PAYMENT_PARTIALLY_REFUNDED'
    | 'PAYMENT_CHARGEBACK_REQUESTED'
    | 'PAYMENT_CHARGEBACK_DISPUTE'
    | 'PAYMENT_AWAITING_CHARGEBACK_REVERSAL';

  export type WebhookPayload = {
    id: string;
    event: string;
    payment?: { id: string; subscription?: string; dueDate?: string; value?: number; externalReference?: string; checkoutSession?: string };
    subscription?: { id: string; externalReference?: string };
    checkout?: { id: string; externalReference?: string };
  };
}
