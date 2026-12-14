import { Subscription } from '@application/entities/Subscription';

export abstract class IPaymentGateway {
  abstract createCustomer(input: IPaymentGateway.CreateCustomerInput): Promise<{ customerId: string }>;
  abstract createCheckout(input: IPaymentGateway.CreateCheckoutInput): Promise<{ checkoutUrl: string; expiresAt: string; checkoutId: string }>;
  abstract cancelSubscription(input: { subscriptionRef: string }): Promise<void>;
  abstract findOpenSubscriptionPayment(input: { subscriptionRef: string }): Promise<IPaymentGateway.OpenPayment | null>;
  abstract listPaidPayments(input: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.PaidPayment[]>;
  abstract listReversedPayments(input: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.ReversedPayment[]>;
  abstract listUnpaidSubscriptionPayments(input: IPaymentGateway.ListPaidPaymentsInput): Promise<IPaymentGateway.PaidPayment[]>;
  abstract parseWebhook(headers: Record<string, string | undefined>, rawBody: string): Promise<IPaymentGateway.BillingEvent | null>;
}

export namespace IPaymentGateway {
  export type CreateCustomerInput = { accountId: string; name: string; email: string };
  export type CreateCheckoutInput = { accountId: string; plan: Subscription.PlanIdType; returnUrl: string };

  export type ListPaidPaymentsInput = { dueDateFrom: string };

  export type OpenPayment = { paymentId: string; invoiceUrl: string; dueDate: string };

  export type PaidPayment = {
    paymentId: string;
    subscriptionRef?: string;
    checkoutSession?: string;
    externalReference?: string;
    dueDate: string;
    amount: number;
  };

  export type ReversalKind =
    | 'REFUNDED'
    | 'PARTIALLY_REFUNDED'
    | 'CHARGEBACK_REQUESTED'
    | 'CHARGEBACK_DISPUTE'
    | 'CHARGEBACK_REVERSAL_PENDING';

  export type ReversedPayment = PaidPayment & { kind: ReversalKind };

  export type BillingEvent = { eventId: string; externalReference?: string; gatewayEvent?: string } & (
    | { type: 'CHECKOUT_PAID'; checkoutId: string; subscriptionRef?: string }
    | { type: 'PAYMENT_CREATED'; paymentId: string; subscriptionRef?: string; checkoutSession?: string }
    | { type: 'PAYMENT_SUCCEEDED'; paymentId: string; subscriptionRef?: string; checkoutSession?: string; dueDate: string; amount: number }
    | { type: 'PAYMENT_REVERSED'; kind: ReversalKind; paymentId: string; subscriptionRef?: string; checkoutSession?: string; dueDate: string; amount: number }
    | { type: 'PAYMENT_OVERDUE'; paymentId: string; subscriptionRef?: string; checkoutSession?: string; dueDate?: string }
    | { type: 'SUBSCRIPTION_CANCELED'; subscriptionRef?: string }
    | { type: 'CHECKOUT_EXPIRED' | 'CHECKOUT_CANCELED'; checkoutId: string }
  );
}
