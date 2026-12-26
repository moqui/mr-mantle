# Accounting native implementation

P1 establishes `AccountingPolicy`, permission-derived capabilities, organization/record checks, scoped queries,
draft document creation, draft journal headers, search documents and read-only setup health. The additive model
contains the locks, dimensions, previews, templates, content and audit fields needed by P2/P3; adoption flags default
to N. No new service references BOSS. Existing financial mutation authorization remains unchanged.

P2 adds the opt-in choke-point guard, typed locks and named exceptions, read-only verification, reviewed
fingerprints and PostingOperation identities, dated reversal and forward issuance deltas. Journal batches use
one transaction per constituent for validation and posting. Templates publish immutable versions and instantiate
unposted drafts. Account assignment dates, required dimensions and scoped journal content are enforced natively.
Reports keep currencies separate and read stored closed-period summaries or live open-period postings.

P3 adds SetupServices configuration validation and conflict-preview cloning, due-only terms, manual dated
CurrencyServices rates and CSV import outcomes, and payment method metadata/masking. PaymentGatewayOrganization
is provisioned outside finance forms; active organization bindings constrain new method gateway choices, and an outgoing
payment goes through the gateway of the account it names only where the paying organization, or a store of it, is bound
to that gateway (`PaymentScope.js` `usesGateway`). The configuration forms never receive credentials or executable
service names. Posted accounting basis and issued identities are preserved. Generic missing invoice-item defaults are
checked using the native invoice resolver; product and category mappings retain its established precedence.

AccountingControls uses spec-local permission groups and covers authorization with artifact checks disabled,
read-only verification, stale previews, concurrent retries, changed-key reuse, lock scopes/expiry/hard boundaries,
closed parents, required dimensions, rollback, reversals, partial batches, immutable templates, attachments,
cloning conflicts, dated rates/CSV failures, masking, gateway bindings and mapping repair. AccountingReports checks
separate currencies, comparison calculations and stored closed summaries. The original ledger baseline remains
18/18 passing. Final full results are recorded in mr-boss/docs/AccountingImplementation.md, including the four
unchanged baseline failures. Revaluation and Projects billing regressions execute with the installed Chrome PDF
renderer. No Node test dependency or BOSS group/service reference was added to a native service, data file or spec.

Final integration: 863 standalone features, 842 passed, four pre-existing failures and 17 skipped. The unchanged
b48e696c baseline reproduces InboxThreads, MantleSearch, WorkTimeEntries and WorkTimesheets. The focused native
controls/reports, original ledger baseline, Products standard costs/revaluation and Projects billing pass 82/82.
Journal/template/payment writers round to the selected currency; clone previews identify destination-incompatible
mappings without blocking independent compatible rows.

Authorized invoice/bill reads compute totals through the existing read-only InvoiceServices.get#InvoiceTotal when
stored totals are absent. The parent record's permission and organization checks precede the child calculation.

Document projections include public or actor-owned counterparty names after the parent record is authorized;
other users' private names are omitted even when artifact authorization is disabled.

## Receivables (P4)

P4 and P5 use Mantle's existing services and extend them with parameters; the review R2 in mr-boss's
`plan/impl-accounting.md` removed what P4–P5 first built beside them.

- **State.** `InvoiceServices.change#InvoiceState` is the guarded status change over Mantle's status flow: finalize
  or approve, resume, cancel, receive and sent. It checks the side's edit permission (`INVOICE_APPROVE` to approve),
  the revision (`lastUpdatedStamp`), the period and accounting locks, the approval preference and that the posting is
  done (an invoice in another currency with no rate does not post, so it is refused, `RATE_MISSING`). Drafts are
  edited through `create#Receivable`, `store#InvoiceDraft`, `store#InvoiceDraftItem` and `delete#InvoiceDraftItem`;
  `reverse#DraftInvoice` calls `reverse#Invoice`.
- **Approval.** A book's approval is an approval of the one model (`mantle.approval`, M5): kind `AakInvoice` for a
  receivable book, `AakPayable` for a payable one, of the invoice and the book's organization, bound to the draft's
  fingerprint (`InvoiceApprovals.js`; the hook `InvoiceApprovalServices.answer#ApprovalKind`). The drafter (of an invoice the
  system makes for another company of ours, who packed or received: `party/OtherCompany.js`) and each user who changed the
  draft are its `ApprovalContributor` rows, and none of them approves it unless `allowAccountingSelfApproval`
  is `Y`, the decision then marked self-approved; a change of the draft voids the approval. Where the kind requires an
  approval (the organization's rules, else the default step where `invoiceApprovalRequired` is `Y`) the finance
  approver's decision goes through the engine's `request` and `decide`, so rules, a quorum and steps apply and the invoice
  moves once every step is approved (`APPROVAL_WAITING` till then). The approval hook checks the step’s permission
  and the organization. It also recognizes a system administrator or someone whose effective Accounting root grant
  covers all organizations.
  Where none is required the workflow's check is the decision, recorded with `record`; R39's payer and an opening bill
  (`AdsImport`) are recorded too.
- **Reads.** `find#Receivables`, `get#ReceivableSummary` and `get#InvoiceFinanceDetail` read the stored
  `invoiceTotal` and `unpaidTotal`, and leave out parties another user keeps private.
- **Print and send.** `get#InvoiceOutput` renders `template/account/Invoice.print.html.fancy` over
  `get#InvoicePrintInfo`, or the template a store or party setting names; Mantle never takes HTML from its caller.
  `send#Invoice` finalizes a draft, freezes the print as an immutable PDF `RecordContent` with copies of the
  supporting files the sender chose by version (`get#InvoiceDeliveryAttachments`), and sends through
  `send#EmailTemplate` (`MANTLE_INVOICE_EMAIL`, body `InvoiceEmail.html.fancy`); the messages are recorded in
  `InvoiceEmailMessage`. A caller with its own print names it with `printLocation` (Projects, for its time detail).
  The HTML fingerprint identifies the print. Each issued PDF and supporting file has a protected use
  and SHA-256 of its raw bytes. `get#IssuedInvoiceFile` checks the invoice reader and returns those verified
  bytes. Sending the same print again uses the original PDF even after the working copy is purged.
  The `IssuedInvoiceContentImmutable` EECA guards the issued path. The `InvoiceFinalizedSendEmail` SECA skips
  an invoice `send#Invoice` issued. `process#InvoiceBatch` sends, finalizes or prints each selected invoice in its own
  transaction; `get#InvoiceBatchResult` reads the result.
- **Credits.** `create#InvoiceCreditMemo` with `linkToOriginal` makes a credit linked to its original
  (`Invoice.creditForInvoiceId`), within the original's total, optionally split over its lines (`allocateToLines`);
  `apply#InvoiceCredit` applies it through `apply#InvoiceToInvoice`. A return's credit over several invoices is linked to none:
  its `ReturnItemBilling` rows name them, and it is applied to each for no more than its lines of it. `InvoiceWorkflowLib.js` has
  the one reading of both kinds: `creditsOf` (an invoice's credits and what each credits of it), `creditedTotal`, `creditLeft`
  and `creditTargets` (a credit's invoices). `ledger/InvoiceBalances.js` `isCredit` (with `creditCondition` for a find) says
  whether an invoice is a credit in a book: a credit memo, and a return's on our receivables (a customer's return on our
  payables is what we owe). An open credit is minus in the aging, statements and reconciliation, under the party credited; it is
  never overdue, collected or dunned, and with the customer's unapplied payments it may cover what is overdue (`COVERED`).
- **Approved time.** `find#ApprovedTimeBilling` and `create#InvoiceFromApprovedTime` bill a project's approved time
  and worker expenses at their billing rates (`ApprovedTimeBilling.js`).
- **Statements.** `CollectionServices.get#Statements` gives one statement per customer and currency over
  `get#ReceivableStatementInfo`: today's open items with their aging as of a date, printed by
  `template/account/ReceivableStatement.print.html.fancy`. There is no opening balance and no stored snapshot.
  `send#Statements` sends each as a PDF through `MANTLE_STATEMENT_EMAIL`, each address in its own transaction.
- **Customer.** `CustomerFinanceServices.get#CustomerFinance` reads contacts, the billing addresses (`sendTo`),
  orders, receivables, payments, agreements and aging through the existing services; masked payment methods only for
  treasury. `store#CustomerIdentification`, `store#CustomerBankAccount` and `store#CustomerTaxRegistration` write the
  finance details.
- **Book day.** `create#Invoice` records the invoice's book day (`Invoice.accountingDate`) and drafter, both audited.

## Payments and settlement (P5)

**Reviews.** A change the user reviews and then confirms is a `PaymentReview` row: its kind (`previewKindEnumId`,
the `PaymentReviewKind` enumeration: settlement, automatic application, settlement draft, state change,
unapplication, gateway action, refund, internal transfer), its status (`PrvDraft`, `PrvReview`, `PrvComplete`), its
user, organization and payment, the fingerprint confirming must match, the request, what the user reviewed and the
result. `store#PaymentReview` keeps it, `get#PaymentReview` reads the user's own, `claim#PaymentReview` begins
confirming with an operation key and `complete#PaymentReview` records the result. A confirmation with the same key and
fingerprint returns the first result; another fingerprint under the key is refused. A payment's version is its
`lastUpdatedStamp`. Each `preview#` service changes no financial record.

**Settlement.** `find#OpenItems` finds a counterparty's open invoices, credits and payments in one currency, a page
for each kind, from the SQL views `SettlementInvoiceBalance` and `SettlementPaymentBalance`.
`find#SettlementAdjustmentAccounts` offers the accounts assigned to the organization chain on the date.
`preview#Settlement`, `get#SettlementPreview` and `apply#Settlement` review and confirm allocations, and discounts or
write-offs (`ItemPromptDiscount`, `ItemWriteOff`) on an explicit account. Confirming applies each allocation through
`apply#InvoicePayment`, `apply#PaymentToPayment` or `apply#InvoiceToInvoice` on the reviewed `appliedDate` and
`accountingDate`, and each adjustment as a credit memo from `create#InvoiceCreditMemo` applied to its invoice.
`store#SettlementDraft` and `get#SettlementDraft` keep the user's selection behind an id for a day.
`preview#PaymentAutoApplication` and `autoApply#Payment` apply a payment to the oldest due invoices.

The `apply#*` services lock the organization and both documents, and refuse for every caller an application dated
before a document's posting, an internal transfer, a gateway authorization or held gateway cash, and an amount finer
than the currency. A person's own call of them (Marble, REST) needs what `update#Payment` asks of each payment
(`PaymentRuns.js` `personPayments`), or for a payment to an invoice the edit permission of the invoice's side, as
`apply#Settlement` does (`personApply`). `unapply#PaymentApplication` refuses the application that funds a completed
refund, and leaves `Invoice.paidDate` as it was. `PostingGuard`, inside `post#AcctgTrans` and the apply and unapply
services, checks the periods, locks, source postings and accounts.

**Payments.** `find#Payments` lists the organization's payments by queue (incoming, outgoing, to validate,
unapplied, refunds, transfers, all) with their application balances; the unapplied queue leaves out transfers.
`get#PaymentFinanceDetail` reads one payment: masked methods, applications, refunds, documents, files and history,
and ledger and gateway rows with their read authority. `get#PaymentAccess` answers what a user may do with its files.
`create#PaymentDraft` and `store#PaymentDraft` write a proposed receipt or disbursement through `create#`/`update#Payment`;
their tx-commit SECAs send a PaymentValidation notice (`send#PaymentValidationNotice`), which
`approve#PaymentValidationNotice` and `refuse#PaymentValidationNotice` answer. `preview#PaymentState`,
`get#PaymentStatePreview` and `change#PaymentState` validate, deliver, confirm, cancel or void through `update#Payment`
along `StatusFlowTransition`, so the Payment SECAs post, void, unapply and clear. `preview#PaymentUnapply`,
`get#PaymentUnapplyPreview` and `unapply#ReviewedPayment` unapply chosen applications through
`unapply#PaymentApplication`. `revert#PaymentPost` and `revert#PaymentApplicationPost` take a `reversalDate`.
A document between two companies of ours is posted and reversed in the books of both, whichever of them the user works
for: the other company's side by the system in its name, for that user (`party/OtherCompany.js` `inBooks`, `postSides`), where the
other company's period and locks hold and a refusal names it; a reversal that does not post there refuses the change whole, also with
the other company's posting guard off, and so does a posting that leaves out a side the document waits for (`BOOK_NOT_POSTED`); an adjustment of no amount
is in neither. A document that is in one of the two books only, since the other company
got its accounting settings later, is applied, adjusted, unapplied and reversed (voided, undelivered, returned) in that book; a person's own `post#Invoice` or `post#Payment`
completes the other with all that belongs to it (`ledger/BookSides.js`). A repost makes the postings again in the books the user works in
and keeps the other's, with a message where that one has another amount, date or currency than the document; an adjustment whose amount changes is posted again in both. A transaction made or taken out in the other company's
books keeps "Changed by user ..." in its `changeReason`, and its `PostingOperation` names that user.
`PaymentLifecycleEvent` keeps each change's reference and reason for History.

**Documents.** `issue#PaymentDocuments` issues a delivered payment's receipt (`PctReceipt`), detail
(`PctPaymentDocument`) and, with a check number, check (`PctCheckImage`), each a PDF of
`template/account/PaymentDocument.html.fancy` under the `mantle@content-large-root` setting; a transfer gets its detail only.
`get#PaymentDocumentInfo` gives the template's values and `get#PaymentOutput` reads an issued document; a check needs
treasury authority. A check whose bank account number could not be decrypted is not made: the delivery goes on with the
other documents and a message names the payment method. Its number is entered again, the payment voided and paid again,
which issues the check of the new payment. The issued PDFs are retained as immutable RecordContent. Payment lifecycle events keep their
reviewed evidence separately, identified by the event and original attachment IDs. A check image may never become
ordinary payment evidence. `save#PaymentContentFile` refuses to replace a file once the payment is posted.

**Gateway.** `authorize#`, `capture#`, `release#` and `refund#SinglePayment` take an optional `operationKey`, lock the
payment, and answer a retry with the first `PaymentGatewayResponse` without calling the gateway; the response records
the key and the refund payment (`operationKey`, `refundPaymentId`). `get#PaymentGatewayActions` finds the payment's
gateway as those services do and the actions the user may review. `preview#PaymentGatewayAction`,
`get#PaymentGatewayActionPreview` and `execute#PaymentGatewayAction` review and run them; a refund is a promised
`create#RefundPayment` and `refund#SinglePayment` for it. An accepted capture delivers and posts; an accepted refund is
delivered and applied to its original (`apply#RefundPayment`); a declined one is `PmntDeclined`; a pending one stays
promised until `lookup#PaymentGatewayDetails` (over `get#SinglePaymentGatewayDetails`) finds the gateway's answer. Every
operation is recorded before it is sent (`GatewaySends.js` `send`, `PaymentGatewaySend`), and so is the gateway's
answer, so a caller that fails afterwards loses neither: the next operation or lookup of the payment takes the answer,
and the same operation asked for again is answered with it and not sent. An approval is for what was sent: a payment
that has another amount or method by then becomes as it was sent, and its order shows the difference. One kept for more
than `mantle@payment-approval-days` (7), or in another currency than the payment has, is not taken but looked up.

**What the gateway approved.** A payment is authorized once: `authorize#SinglePayment` answers the approval it has until
that expires or is released. One that waits again while its approval may still stand, as after a declined capture, has
that again when the gateway says it stands for the same amount and method; else it is released before another is sent
(`GatewaySends.js` `useStanding`, whoever asks). Where the gateway can do neither, nothing is sent and the payment is
not cancelled (`GATEWAY_APPROVAL_STANDS`) until a person records what became of it. Its gateway, reference and approval
code stay while the gateway has it (`GATEWAY_REFERENCE_FIXED`). No more is captured than was approved
(`GATEWAY_APPROVAL_EXCEEDED`), and a lookup brings an authorized payment down to what the gateway holds. A capture of a
part makes the payment that amount. A refund whose payment went with the change gets another, and counts against the
original from the moment it is sent; what a return's credit pays out this way is not applied to an invoice meanwhile
(`REFUND_PENDING`).

**Money a gateway took** is refunded, not cancelled. No one, an administrator included, cancels, voids or sets back a payment
whose capture or sale succeeded and is not given back in full (`GATEWAY_MONEY_TAKEN`; `GatewaySends.js` `requireMoneyBack`),
nor a refund its gateway made: not by `change#PaymentState`, `void#Payment`, `update#Payment` or REST, nor by an invoice
cancelled with its payments. The way is to take it off its invoice, then refund it; the invoice can then be cancelled, and
the payment stays with its refund. A payment with a completed refund is not voided either, whoever took it
(`REFUND_FUNDING_IMMUTABLE`): the refund would be left without it. An invoice cancelled with its payments first releases the
authorized ones at the gateway, each in a transaction of its own; when one is not released, nothing is cancelled, and it says
why and which were released before it. Those stay promised, as the gateway has them, and the next cancel goes on from there.
A payment recorded by hand that no gateway took and no refund gave back is voided as any, and one of stored value, whose void
gives it back. Money given back at the gateway's own console: a charge voided there before settlement is found by a lookup
and makes the payment void, with a notice; a refund made there is a transaction of its own that no lookup finds, so a person
records it with a reviewed refund (`preview#PaymentRefund`, `refund#ReviewedPayment`) with its reference.

**Answers not known.** An operation whose answer is not known, or that the gateway holds for review, blocks every later
operation, and a change of the payment's amount or method, until the lookup settles it. `record#PaymentGatewayOutcome`
records by hand what the gateway did, at a gateway with no lookup or once a lookup made a day or more after the send could
not tell; it needs the gateway's own reference of an authorization or a refund, one no other payment has there. A wrong
record of done is not asked about: the payment shows what no one took, or the refund no one made, until a person corrects it.
Of a capture recorded as not done the gateway tells that it took money, not how much: one sent for a part counts as that
part, also when all of it was taken there; and so does a payment whose amount was lowered after its approval, when the whole
approval was taken at the gateway's own console. At a gateway with no lookup a wrong record of not done is not found either:
an operation it still holds is waited for, and an approval that is given up is released there first.

**Found late.** An authorization or a refund recorded as not done, and an approval recorded as released, is still asked
about for `mantle@payment-not-done-days` (30), each by itself (`ask#PaymentNotDone`), and a notice of Authorize.Net
finds it by its answer's reference. An approval found is the payment's when that was not sent again or given up, and
opens an invoice's attempt again, which is captured, or released if the invoice is paid; else the order and the payment
show the reference to release at the gateway until it has ended there. Money found taken that the payment cannot have is
a delivered payment of its own, an open credit in the Unapplied payments, and a refund found made is recorded. The
notice `PaymentFoundLate` tells each of these to the organization's users with `PAYMENT_VIEW` and `PAYMENT_EDIT`, with
whose it is, the amount and the reference; and once a send whose payment was never saved, which is kept for the same
days. An open credit stands in payables until it is applied.

**Sent, with no answer recorded.** `find#OpenPaymentGatewaySends` lists an organization's sends that stay
(`PaymentGatewaySend`), also those of a payment that was never saved, and the new cards whose answer was lost, each with
the reference to look for at the gateway. Gateway transactions in Accounting shows them above the answers, and the notice of
a payment that was not saved opens it.

**Taken here, voided there** (`foundVoided`). A lookup that finds the transaction of a delivered payment ended at the
gateway, with no refund here that says why, voids the payment, and what it paid is due again. One that the bank confirmed,
or that several orders share, stays as it is: the money is told as voided (`voidedThereDate` on the approval, a warning on
the payment and on its order) until a person records its refund, or a lookup finds it there again. The notice
`PaymentFoundLate` tells of both.

**Taken at the gateway itself** (`takenOther`). A lookup answers what the gateway took (`capturedAmount`: Authorize.Net's
`settleAmount`, PayTrace's `settle_amount`), and the books never say that more was taken than the gateway did. The amount the payment
would be recorded with is recorded. Another amount is not, whoever asks: the payment stays as it is, and what the gateway answered is
kept (`takenThereDate`, `takenThereAmount` on the authorization or the lost capture) and told by a warning on the payment and on its
order (`paymentTakenThere`) and the notice `PaymentFoundLate`, until a lookup says otherwise. When the gateway does not say how much,
the release of what an order left records nothing either; a lookup or a capture that was asked for records the payment's amount and
says so. A release that the gateway's adapter refuses because the money was taken (`ALREADY_CAPTURED`, PayTrace) is told in the same way,
and a lookup that still says authorized does not undo it. A payment shared by several orders is not compared.

While that is kept, no authorization or capture is sent for the payment (`begin#PaymentGatewayOperation` answers
`GATEWAY_TAKEN_OTHER`, whoever asks). Its order ships as with a declined card: the shipment and the invoice are made, the other
payments of the order are captured, and the invoice stays unpaid for the rest; an order of the shop's checkout is put on hold. The
payment page neither captures nor releases it, and `done` cannot be recorded for its lost operation when the amount is known.
Accounting settles it (`settleTaken`), after the gateway was asked once more:

- **An amount is told, less or more than the payment:** `capture#SinglePayment` of that amount (Capture payment in Accounting, or
  Gateway Capture on the payment) makes the payment that amount and records it as taken, with nothing sent. It is not recorded as less
  than is applied. What a payment that was given up had taken is a delivered payment of its own.
- **It does not say how much:** a person enters the amount in Gateway Capture, no more than was approved.
- **It was given back at the gateway, or is released from here:** the next lookup, or the release, ends it, and the payment can be
  sent again.

**The gateway jobs.** The job `run_PaymentGatewayLookups` (every ten minutes) asks for the lost, the held and these,
each later than the time before and the longest not asked first, and logs which; `poll#PaymentGatewayDetails`, paused as
seeded, asks for all of them and for every authorized and delivered payment.

**An order's money over its invoices** (`OrderSettlement.js`). Money taken on a sales order goes to the order's own issued,
undisputed invoices right after the change that made it possible is committed: an invoice issued, a payment taken or posted, a part
cancelled. That runs as the system; the invoice's status history says what set it off and which user did. The daily job
`settle_WaitingOrderPayments` applies what a stopped server or another change in the way left. It charges no card. Money that
waits (its posting is in the error journal, a person took it off an invoice, another party paid it, it is in another
currency, or its gateway's answer is not known) stays, and the order says so.

**The authorizations an ended order leaves** (`OrderReleases.js`; which, `OrderSettlement.js` `leftOver`).

- **An order that is cancelled, rejected or completed:** they are released once the order is paid another way: everything packed or
  shipped is billed, and each of its invoices is paid by money captured or received. Settled, cleared or reconciled is not needed;
  promised or authorized does not count. The freight, tax or discount of a part that nothing was sent of is not to bill. So a partly shipped order whose rest is cancelled keeps its card until then, and an order
  completed before its capture keeps it too. This is asked when the order ends, when an invoice of it is paid or cancelled, and daily.
- **A part cancelled on a live order:** its authorization is released when the money taken and the approvals that stand on the
  other parts cover what those have to bill and owe. A payment declined, cancelled or only promised covers nothing, and an authorization no more than was approved. A part partly
  shipped, whose rest is cancelled, must itself be paid another way too. If it is not then, its card waits for the order to end.
- **How:** a worker releases each under its payment's lock, so one release is sent. The gateway is asked first: only what it says is
  still only authorized is released, as a release would void what a person captured there by hand; what was taken or has ended there is
  recorded, and another amount taken than was authorized is told. The payment goes back to promised, and its status history names what ended the order and the user.
- **Left alone:** one still open on the payment page, or shared by several sellers' orders. Money taken is refunded by a person.
- **Again:** `settle_WaitingOrderPayments` tries again each day what was not released, for `releaseMinutes`, until the gateway has
  refused three times. It releases nothing at a gateway that has no look-up, except a hold on a financial account of ours. One the gateway cannot tell about is asked again for
  `mantle@payment-not-done-days` after it was authorized; one whose answer is lost is left to `run_PaymentGatewayLookups`.
- **Said:** until it is released, the order shows the alert `paymentLeft`. On a completed order it counts only what is over once the
  other authorizations cover what is still to bill and unpaid, so a capture still to come raises none.

**A new card for a customer** (`CardEntries.js`, `mantle.account.CardEntryServices`). The number is typed at the
gateway, in its own page or in its fields, and never reaches this server. A gateway takes part by services on its
`PaymentGatewayConfig`: `cardEntryServiceName` (`prepare#CardEntry`: whether it can, and what the user's window shows),
`cardFindServiceName` (`find#EnteredCards`: the cards it keeps under an entry's label, or in the customer's own record) and,
for fields that give a token, `cardStoreServiceName` (`store#EnteredCard`), or for a page of its own
`cardRemoveServiceName` (`remove#EnteredCards`). One without the first two keeps no card this way. The record a card
is for opens the entry (`PaymentCardEntry`), which keeps what the customer agreed to: a sales order does by
`open#SalesOrderCardEntry` (`SalesOrderCards.js`), for its editor and a payer of the part, at the gateway its store
takes cards through, or for an order of no store at the organization's only one that takes them. Its page is BOSS's
(mr-boss `OrderCards.js`). A card for one order alone pays for nothing else.

That card is removed here and at the gateway when its order is done with it: the order is cancelled or rejected; or it is
paid in full with no payment of it promised, authorized or without its gateway's answer; or it is not placed 30 days after
the card was added and no payment is authorized with it; or it was completed 60 days ago, whatever it still owes; or no
payment names the card a day after it was added. A deposit does not end it. A payment promised with a removed card stays:
placing the order says to add a card again and does not send it, and authorizing it is refused (`CARD_REMOVED`). The
agreement is of the card's record at the gateway (`gatewayCustomerId`), so a card edited here, which is a new payment
method, stays under it; moving a kept card to another gateway needs `PAYMENT_EDIT`, as its references do.

The job `finish_CardEntries` (every five minutes) removes these and looks for a card whose answer was lost or whose window
was closed early. A gateway that cannot be read is asked on, after 30 days once a week, and those who handle the
organization's payments are told once (`PaymentFoundLate`).

Each entry has a record of its own at the gateway, under its `entryLabel`: a customer record made for it alone, whose page
the window shows, or the vault customer its token is stored as. A card in it is the entry's, with the entry's agreement,
however late it is found, so any number of people add cards for one customer at once. Another choice for the same order is
another entry. The record of a one-order card is removed as a whole; so is one with no card, a day after its page's time.
What a customer adds themselves, in the Shop or with a payment they keep the card of (`payerCard`), is in their own record
there, which staff never add to. A card in it gets its payment method in a transaction of its own under a lock of the
customer and gateway (`GatewayLib.js` `keepCard`), so it stays when the payment is rolled back and is never two methods.
Which cards are there is read before such a payment is locked, for five seconds at most; when its answer was lost, only a
card that was not there before is kept, and none when that was not read. A card typed a second time is a second method; the order's page says that one like it is on file.

**Searches and shared payments.** `find#PaymentGatewayTransactions` and `find#PaymentGatewayProviders` search the
responses. Real gateways (Braintree, PayTrace, Authorize.Net) implement the same interfaces. Only a payment shared by a
group of orders is captured in parts, each shipment's invoice on its own, where its gateway allows several captures. One
that allows a single capture is charged at the first shipment for what the orders need by then (`OrderGroups.needed`),
so a discount given after the authorization is never taken, and the payment becomes that amount. A capture made for a
change that then failed counts first for the next shipment, whichever invoice it was for, and a renewal of the
authorization whose answer was lost is taken from its lookup. What a later discount leaves over is unapplied credit.

**Movements.** `PaymentOrganization` says which way a book's money moves and on which method (`legRole`,
`legPaymentMethodId`; empty for a seller that has no money of its own in a shared payment). `PaymentLeg` is one movement
of it, with its posting, bank match, deposit and bank file. A payment has one leg a side, made with it. A shared payment
its gateway captures (`GroupCapture.js`) has one for each successful capture, made where the capture is posted, with
the capture's `paymentGatewayResponseId` and amount; before the first it has none. A capture with no answer yet is decided
by `get#SinglePaymentGatewayDetails`, which records it at its own amount; until then the payment is not delivered
(`GROUP_CAPTURE_PENDING`) and a shipment looks it up instead of asking for another. The `Payment` views have a row for
each book and no leg fields, so a payment captured twice is listed and summed once. `PaymentLegAndPayment` has a row for
each movement: bank matching, deposit slips and the period close read it, by the movement's own day and amount, and a
capture counts while the rest of its payment is not captured.

**Refunds.** `create#RefundPayment` takes an `accountingDate` and refuses more than the original less its other
refunds, pending ones included. `get#PaymentRefundSummary` gives what is left to refund, and `get#PaymentRefundPlan`,
`preview#PaymentRefund`, `get#PaymentRefundPreview` and `refund#ReviewedPayment` review and confirm a manual refund
through it, so the Payment SECAs post it and it is applied to the original.

**Transfers.** `get#InternalTransferPlan` checks a transfer and plans its payments and postings;
`preview#InternalTransfer`, `get#InternalTransferPreview` and `create#InternalTransfer` review and confirm it, with
`find#InternalTransferMethods` and `find#InternalTransferFeeAccounts` for the choices. A transfer is one delivered
`PtInternalTransfer` payment from the organization to itself, `paymentMethodId` the from method and
`toPaymentMethodId` the to method, through `create#Payment`. Its `PaymentGlPost` SECA runs `post#Payment`, which posts
the outgoing and incoming transactions through the `PtInternalTransfer` transit `PaymentTypeGlAccount` (258300000 by
default); `get#PaymentMethodGlAccount` takes `isPayable` so each side finds its own method's cash account. A fee is
its own `PtDisbursement` payment to an outside party, by default the from bank's party, posted to the chosen expense
account (`Payment.overrideTypeGlAccountId`), and points at its transfer (`Payment.feeForPaymentId`). One service
transaction holds them all, so they post together or not at all. A fee above the organization's payment approval amount
(below) is therefore refused at the review (`TRANSFER_FEE_NEEDS_APPROVAL`).

**Between organizations.** A shared payment applied to another seller's invoice leaves `GatDueToOrg` in the receiver's
book and `GatDueFromOrg` in the seller's, each entry naming the other organization (`ledger/GroupPosting.js`).
`mantle.ledger.LedgerReportServices.run#OrganizationBalances` reports what each other organization owes by currency, through
a day, and says where the two books differ. `mantle.account.OrganizationSettlementServices` settles a pair's net balance in
a currency with one delivered `PtOrgSettlement` payment from the one that owes: `preview#`, `get#...Preview` and
`create#OrganizationSettlement` review and confirm it as a transfer is, in full or for an amount, for what is due through a
day. `OrganizationSettlements.js` posts it for `post#Payment`, so it has no `PaymentTypeGlAccount`: each book clears its own
due accounts, both ways, at the base amounts they were booked at, against its cash at the day's rate, and books the
difference to its own `GatForExGain` or `GatForExLoss`. A payment that no longer fits the balance is refused
(`DUE_CHANGED`), also when it is made another way. What earlier settlements paid counts whatever day is asked for, so the
same days are not settled twice. `reverse#OrganizationSettlement` voids the payment and reverses both postings, which makes the amount due again;
a reconciled one is refused. Each service needs payment view and edit authority in both organizations, so a user who has
made one organization active works in that one alone and is refused, and reverting its posting by any other service asks
for the same authority. A settlement funds no application and no refund, and has no unapplied total.

## Payables (P6)

**Supplier profile.** `mantle.party.supplier.SupplierProfile` keeps an organization's profile of a supplier as
effective-dated rows with audit-logged fields: the default payment term of its bills (`settlementTermId`) and
self-billing (`isSelfBilling`). `mantle.party.SupplierServices.store#SupplierProfile` ends the row in effect and
starts the next (`SUPPLIER_TERMS_EDIT` for these finance fields; Purchasing adds the buyer fields under
`SUPPLIER_PROFILE_EDIT`); `get#SupplierFinance` reads a supplier's bills, payments, open, in-review, held and overdue
amounts, agreements, profile rows and, by permission, its masked bank accounts, masked identifications (never a tax
one: `PtidSsn`, `PtidFein`, `PtidFuid`) and tax registrations. The `CustomerFinanceServices` writers take `side`:
`check#CustomerScope` counts only that side's relationship (a customer's sales or current `PrtCustomer` relationship;
a supplier's bills, purchase orders or profile; an employee's payroll invoices, those of an employment, left out, while a
pay run's third-party payee stays a supplier) and refuses an internal organization and a current employee of any
organization, whose identifications and payroll bank accounts are People's (SEC-BOS-82: payroll changes them with
`store#PayrollBankAccount`, and `store#CustomerBankAccount` refuses a `PmpPayroll` account); a supplier's
identifications need `PAYABLE_EDIT`, and `store#CustomerIdentification` refuses the tax types.

**Payment methods.** `mantle.account.PaymentMethodServices` called by a person (a screen, REST, an app's service) asks
`account/PaymentMethodAccess.js`. A bank account needs `PAYMENT_EDIT` and `BANK_RECONCILE`, and is not an employee's; an
internal organization's own needs `BANK_RECONCILE` in it; a payroll one is changed in People only. A card needs
`PAYMENT_EDIT`, `RECEIVABLE_EDIT`, `CARD_NUMBER_EDIT`, `SALES_ORDER_EDIT` or `SALES_ACCOUNT_EDIT`. The party is one the
user reads, with records in one of their organizations or in none yet; one's own methods are one's own to change. The
trust level, ledger account, gateway profile and balances need `PAYMENT_EDIT`. Mantle's own services beneath have checked
theirs.

**Due date.** `checkSet#InvoiceDueDate` (the `InvoiceSetDueDate` EECA): the invoice's term, else the newest agreement
term, else for a bill the supplier's term in effect on the invoice date, else for a receivable the organization's.

**Intake and approval.** `mantle.account.InvoiceServices` (logic in `account/Payables.js`):
- `find#Payables`: a page of an organization's bills by queue (incoming, review (received, awaiting approval), held,
  approved, due (approved, unpaid and due within 7 days, the overdue included), overdue, credits, a person's expenses,
  all), each with its open holds (`PAYABLE_VIEW` or `ACCOUNTING_VIEW`).
- `import#Bill` (`PAYABLE_IMPORT`): a draft bill keyed by organization, supplier and the supplier's reference, one line
  for an amount given and the file as its content; a repeat is refused (`BILL_DUPLICATE`) naming the first. For a
  receipt (`shipmentId`) billed as a draft without a reference (self-billed), the file is attached to that draft, which
  takes the reference; a later upload for the receipt, or one whose bill is no longer a draft, is refused naming it.
- `create#InvoiceFromSource` (`PAYABLE_EDIT` for a purchase, `RECEIVABLE_EDIT` for a sale): the ordered basis
  (`create#EntireOrderPartInvoice`) or, for a purchase, the received basis (`create#PurchaseShipmentInvoices` with
  `acceptedOnly`), each delivered receipt once; the order's payments are marked for the invoice and apply when it is
  approved; a source with nothing left to bill is refused, naming its last invoice (`SOURCE_ALREADY_INVOICED`); a retried
  operation key answers first. An order part billed in part, or added to since, is billed for the rest of its lines, discounts,
  tax and charges. With nothing left, `create#EntireOrderPartInvoice` makes no invoice, nor does a shipment of lines that are all
  billed, unless a sale's part has charges no invoice has: they are billed by the next shipment of it, where they come to more
  than nothing (`ShipmentCharges.js`).
- `request#InvoiceApproval` (`RECEIVABLE_EDIT`): a customer's draft that needs an approver sends `InvoiceApproval` to the
  organization's users who hold `INVOICE_APPROVE` and may open a customer's invoice (`ACCOUNTING_VIEW`, `ACCOUNTING_ADMIN` or
  `RECEIVABLE_VIEW`), and answers how many they are (`notifiedCount`); its approval, finalization or cancel marks it read.
- `request#PayableApproval` (`PAYABLE_EDIT`): an incoming bill is received and `BillApproval` sent to the
  organization's users who hold `INVOICE_APPROVE`.
- `approve#Payable` (`INVOICE_APPROVE`): a bill's posting day when given, then `change#InvoiceState`'s approval; the
  bill's `BillApproval` notifications are marked read.

**Holds.** `mantle.account.invoice.InvoiceHold`, kept by the book that placed it (`organizationPartyId` and `direction`:
on an invoice between two of our organizations the seller does not see the buyer's hold, though it still stops a payment
from either side), reasons of enumeration type `InvoiceHoldReason` (match exception, AP
review, supplier dispute, bank detail change). `hold#Invoice` (`INVOICE_HOLD`; a payable only, one open hold per
reason), `request#HoldRelease` (`PAYABLE_EDIT`; records the request and sends `BillHoldRelease` to the organization's users who
hold `INVOICE_HOLD_RELEASE`), `release#InvoiceHold` (`INVOICE_HOLD_RELEASE`; never by the placer, `HOLD_RELEASE_SELF`,
with a reason; marks the hold's notifications read and, for the last hold of an approved bill, applies its waiting
payments) and `get#InvoiceHolds`. The hold
guard, `InvoiceWorkflowLib.requireNotHeld` (`INVOICE_HELD`), runs in `change#InvoiceState`'s approval of a bill, in the
rules every application checks (`PaymentSettlement.checkApplication`, so `apply#InvoicePayment`,
`apply#InvoiceToInvoice` and `apply#Settlement`), in `create#InvoicePayment`, and in the open items
(`find#OpenItems` gives a held bill the reason `INVOICE_HELD`; `InvoiceFinance.heldInvoiceId` is a sub-select of the
book's open holds). `apply#PaymentForInvoice` and `apply#InvoiceForPayments`,
which the `PaymentApplyForInvoice` and `InvoiceApplyForPayments` SECAs call, leave a held bill's payments unapplied
with a `PAYMENT_HELD` warning. There is no flag: no flow spec holds a bill.

**Who reads the children.** The organization filters (`data/15-seed-initial/OrganizationFilters.xml`) reach the children of
orders, invoices and payments by fields the entity rules copy from the parent (`order/OrderScope.js`,
`account/InvoiceScope.js`, `account/PaymentScope.js`) and refresh when its parties change. An order's children are read by
its seller and its internal buyer. Both sides of an invoice read its lines, parties, details, line links, terms, due
schedule and contact mechanisms. One book alone reads its holds, matches, schedules, landed cost, sent and received
messages (the issuer's, unless the row names the other organization), runs, checks, reviews, payment links and fraud
evidence (who collects), and deductions and budget allocations (who pays). A view that joins one of them needs an alias of
its field, or `filter-through`. A part that no such field is copied to is held as the record it hangs on, by
`filter-through` on its relationship: a transaction's entries, a financial account's transactions, the bank account or card of a
payment method, and that by its owner.

**Paying a bill nobody approved (R39).** Money about to move may be refused; money already moved is always recorded
(`InvoiceSettlement.js`). The `PaymentBillApproval` SECA refuses the delivery of a payment for such a bill where
`invoiceApprovalRequired` is `Y`, and otherwise approves the bill for its payer (`approveByPayer`). Before a gateway is asked
for the money (`capture#`, a sale, `refund#SinglePayment`, an order's payments), `requireChargeable` runs the whole approval
in a transaction that is rolled back, and reads the payment's own book day (`PostingGuard.cashFindings`: the fiscal period and
the posting locks of each organization whose cash moves), so nothing it refuses is found after the charge. A capture of an
unapproved bill in a transaction that captured another before is not sent (`capture#SinglePayment`, and
`authorize#SinglePayment` for a sale, answer `reasonCode` `BILL_BUSY` with a warning and no error), so the transaction keeps
the record of the earlier charge. A charge the gateway reports as made is delivered whatever
the bill's state, and stays unapplied with a `PAYMENT_UNAPPROVED` warning until the bill's approval applies it; its posting,
refused by the guard, is held in the error journal (`PAYMENT_UNPOSTED`) for finance to post. An approver of the buyer alone
leaves it waiting for a user of both organizations (`PAYMENT_WAITS`). An order's unapproved bill takes no payment. An order's payment that does not name
the invoice is applied after its delivery, as the caller's own posting, so with the posting guard on
`apply#OrderPaymentsToInvoice` charges nothing for a caller the guard would refuse, one with no user included
(`requireApplicable`, `ORGANIZATION_DENIED`). Between two internal organizations the caller names the side it pays in (`organizationPartyId` or
`direction`); only a user of the seller, or no user, settles as the seller.

**Receipt billing (D2).** `create#PurchaseShipmentInvoices` and `create#SalesShipmentInvoices` take `acceptedOnly`: a
receipt's accepted quantity only, no leftover line and no charge or service line. A receipt that stands billed, as one matched
to the supplier's bill, is not billed again by its shipment. With
`AccountingPolicy.receiptInvoiceSelfBilledOnly` Y (off by default; a preference `store#Preferences` sets),
`ShipmentIncomingDeliveredCreateInvoices`
bills a delivered receipt only for a supplier whose profile in effect is self-billing, and then with `acceptedOnly`;
otherwise the bill comes from the supplier or the order. A receipt with nothing accepted leaves no empty bill. OrderProcureToPayBasicFlow asserts the SECA's bill with its
freight line, so the rule is a flag; BOSS's demo organization turns it on.

**Units.** What is ordered and billed (`OrderItem`, `OrderItemBilling`, `InvoiceItem`, `ReturnItemBilling`) is in the order
line's unit, with the line's price; what is moved (reservations, shipment items and sources, issuances, receipts, return
items) is in the product's stock unit, and an asset's cost is for one stock unit. `service/mantle/order/LineUnits.js` goes
from one to the other with the factor of `OrderServices.get#OrderItemStockFactor`: two boxes of four are shipped as eight
pieces and billed as two. A billed quantity keeps six decimals. A part of a line is counted from the line's start: its
quantity is what is billed with it less what stands billed before it, and its money is what all of that comes to, rounded
half up, less what the parts before it came to. So the parts of a line add up to the line, also after one of them is
cancelled and billed again. A box of three at 10.00 shipped by the piece is billed 3.33, 3.34 and 3.33; where the part's
quantity does not come to that amount, the invoice line has the nearest one that does (0.334) and the billing link the
part's own (0.333334). The stock of a line has no more decimals than its quantity says: 2.833333 boxes of twelve, what is
left of three with 34 pieces shipped and the rest cancelled, are 34 pieces. All that was shipped comes back, also where what
was billed of it misses that by the rounding of the unit.

What a part came to is kept on its billing link (`OrderItemBilling.partAmount`, `ReturnItemBilling.partAmount`), without the
discounts, charges and tax under the line. The next part is counted from it and not from the invoice, so what a person takes
off an invoice, or puts on it, is not billed or taken back by the next one. Whatever makes a link of such a line gives it:
the invoices of a shipment, of an order and of a project's milestone, `apply#InvoiceItemToOrder`, a supplier bill's match and
the credits of a return. It is empty for a line in the product's own unit, for a link made by hand, whose part is its
quantity times its amount, rounded, and for one that is cancelled or unapplied. A match that is unapplied gives a link the
quantity and the `partAmount` it had before.

A line in the product's own unit, or in a unit with no conversion to it, is billed as moved.

A discount, charge or tax under a line that is cut (`cancel#OrderItem`, `reject#OrderItem`) keeps the share an invoice of what is
left would have, or what was billed of it where just that much of the line is billed (`cutAmount`), so nothing
is left to bill then, unless its amount was changed after it was billed.

Whatever bills an order line, in any unit, locks the `OrderItem` of all the lines it bills before it reads what stands
billed of them (`LineUnits.js` `lock`), so two invoices of a line made at the same moment are made one after the other, and
the second bills only what the first left, of the line as it stands then (`lock` answers the locked lines): the invoices of
a shipment (its lines and the charges of their order parts), of an order and of a project's milestones,
`apply#InvoiceToOrder`, `apply#InvoiceItemToOrder` and a supplier bill's match. So do `unapply#InvoiceItemFromOrder`,
`unapply#InvoiceMatch` and `cancel#Invoice`, which free what was billed. A service that bills lines in more than one call locks them all
before the first (`create#ProjectInvoice`, `create#InvoiceFromSource` for several deliveries), and one that packs a
shipment's sources and then the shipment in one transaction locks the shipment and its lines before the first source
(`finalize#DropShipPurchaseOrder`). The lock is `for-no-key-update`, so it does not wait for a transaction that issued stock
of the line, which may be about to bill it too; a match, which issues nothing and must see every receipt, locks for update.

**Locks.** The records of an order are locked in one order, written in `service/mantle/order/OrderLocks.js`: shipments, order
parts, order headers, order lines, returns and their items, what moves for a line (sources, reservations, issuances, receipts,
stock), then the organizations whose books the transaction comes to, invoices and payments; several of a kind by their ids. So
of a pack, an invoice, a cancel, a hold and a settlement of one order at the same moment one waits for the other, and never each
for the other. Its functions lock what a service needs before it starts: `order` (a change of an order or an invoice of all of
it), `withOrder` (the same around a service that locks the order too), `totals` (its parts and header, before a line is added or a shipment of it is
made), `shipment` (packed, shipped, received, cancelled or billed, with the orders and returns on it), `sources` (before stock is issued to them), `returnedLines` (a
return's item added or changed), `wholeReturn` (one settled, cancelled or closed), `invoice` (before it is cancelled). A finance operation locks the organization, and so
does a posting where its postings are guarded (`postingGuardEnabled`); all of its others wait for it, so it comes late: a pack holds it
only while it issues its invoice, with the capture of the order's card. Without the guard a pack, an invoice, a capture and the application of a payment leave the
organization free. A payment whose money may be recorded has its organizations locked before it, so that the transaction that had the
gateway take the money is not the one a deadlock ends: a capture, a refund, a sale, a look-up that finds money, an answer left to
record and an authorization that first asks about an earlier approval (`GatewaySends.js` `organizationsFirst`), the release of what an
ended order left, which asks first too (`OrderReleases.js`), and any other change to Delivered (the `PaymentOrganizationsFirst`
SECA). Another authorization or release, which may find a refusal left to record, and a look-up that finds nothing keep no one waiting.
Work in a transaction of its own must not want what its caller has locked, as the caller waits for it. So the check of a bill's
approval before its payment is sent (`InvoiceSettlement.js` `refusal`) does not lock the organizations the payment has
(`EntityLib.js` `withCallersLocks`), and one that this transaction changed before, for an earlier bill, is refused as `BILL_BUSY`
before the gateway is asked; one that somebody else has is waited for. On a database without Postgres's no-key lock, as MySQL, nothing can
name a locked organization, so there the check runs before the payment's organizations are locked (`organizationsFree`). A cancel of an invoice with its payments releases them, each
in a transaction of its own, before it locks anything (`InvoiceWorkflow.js` `releaseFirst`). Then it locks the invoice and the
payments and reads them again (`GatewaySends.js` `lockToEnd`): one captured or approved again meanwhile stops it. A capture under way
has the payment and will want the invoice, so a release or a cancel waits for it a few seconds only (`LockWaits.js`) and is refused as
`PAYMENT_BUSY`, to be tried again; the capture goes on. An invoice with a credit that stands is not
cancelled (`INVOICE_CREDITED`, `cancel#Invoice`): its credit is cancelled first, and one paid out as a refund keeps its invoice.

A discount, charge or tax under a line that does not have the line's quantity is billed with each part as a share of its
total, in a quantity of 1: the share up to the end of the part, rounded, less the share up to its start. What is left of it is
therefore counted in money, not in quantity, by the invoice that bills the last of the line, whatever is shipped by then, and
by an invoice of the whole order (`LineUnits.js` `leftOf`, which `create#InvoiceFromSource` also asks whether anything is left).

The stock checks of an order (`check#AvailableInventory` for a line that is added or changed, `place#Order` for the order,
`check#ProductUsable` for a discontinued product) compare the stock a line needs, not its quantity in its own unit.

**Cost centers (AC-22).** `OrderItem.costCenterId` and `InvoiceItem.costCenterId`: a bill or invoice line made from an
order line takes its cost center, and the invoice postings (`post#Invoice`, `post#InvoiceAdjustment`) carry the line's.

## Matching (P7)

**Policy.** `mantle.account.invoice.InvoiceMatchPolicy`: an organization's match policy as effective-dated rows with
audit-logged fields, for the organization (no product and no category), a product category or a product; a product row
wins over a category row, which wins over the organization's. A row has the bill basis (`ImbReceived`, accepted receipts,
three-way; `ImbOrdered`, two-way), receipt required on the ordered basis, a quantity and a price tolerance (each the
larger of a percent and a fixed allowance), the variance action (`ImaHold`, `ImaWarn`) and the self-billing default that a
supplier's first `SupplierProfile` row takes. With no row in effect: received basis, no tolerance, hold.
`InvoiceMatchServices.store#MatchPolicy` (`ACCOUNTING_ADMIN`) ends the row in effect for the scope and starts the next
(`POLICY_OVERLAP` before a later row), `end#MatchPolicy` ends a category or product row, `get#MatchPolicies` reads them.

**Match.** `mantle.account.invoice.InvoiceMatch` (one applied, `ImApplied`, per bill; `ImUnapplied` when undone) and
`InvoiceMatchLine`: each allocation of a bill line to an order line, and on the received basis to one receipt, with its
snapshot (bill and order quantity and price, accepted, held and earlier billed quantity), the policy row it applied, its
exception, and the billing link it wrote with that link's quantity before. Logic in `account/InvoiceMatch.js`:
- `evaluate#InvoiceMatch` (`INVOICE_MATCH`, `PAYABLE_VIEW` or `ACCOUNTING_VIEW`), read only: an applied match checked
  against its sources now, else the allocations given or the proposal (the line's billing links, else the approved order
  lines of the product from the supplier, oldest first, on the policy's basis).
- `apply#InvoiceMatch` (`INVOICE_MATCH`): the allocations checked again under lock (organization, bill, order lines in
  order) and refused when the source does not allow them (`SOURCE_INVALID`, also for an order in another currency;
  `ALREADY_BILLED`, `MISSING_RECEIPT`, `QUANTITY_EXCESS`). Other bills' billing, this bill's earlier allocations (a
  running total per order line and per receipt) and the allocation together may not pass the source's base (accepted
  less held, or ordered) plus the tolerance, the larger of the policy's percent of the base and its fixed quantity. It
  writes or updates `OrderItemBilling`; a receipt with no invoice gets the bill line once links with a quantity cover its
  accepted quantity, as `apply#InvoiceItemToOrder` does. An exception that holds by its policy (price outside tolerance,
  quantity not matched, no source, no receipt where required) places the `IhrMatchException` hold naming the rule,
  through `InvoiceWorkflowLib.placeHold`, the hold creation `hold#Invoice` uses after its own `INVOICE_HOLD` check: a
  match operator need not hold `INVOICE_HOLD`, and an approver who did not apply the match releases it with
  `release#InvoiceHold`. Each line keeps every exception code (`exceptionCodes`). A retried operation key answers first.
- `unapply#InvoiceMatch` (`INVOICE_MATCH`): links back to their quantity before (zero when the match made them); a
  receipt that names the bill names another bill still linked to it, or none; the hold stays.
- Quantity in quarantine (an accepted receipt whose asset is `AstQuarantine`) is held and left out (D21). There is no
  inspection record yet (CX-QUALITY), so the inspection check is reported unavailable, never passed (F50). Service lines
  are not matched until Purchasing's acceptance exists.

**Re-evaluation.** The `AssetReceiptQueueMatchReevaluation` EECA (a receipt created or removed, or its accepted
quantity, order line or asset changed; not a write of its invoice) and `InvoiceItemQueueMatchReevaluation` call
`queue#MatchReevaluation`, which reads the match lines by index and marks the applied matches of the receipt, order line
or bill stale. The `run_MatchReevaluation` job (`run#MatchReevaluation`, every five minutes) evaluates each stale match in
its own transaction (`reevaluate#InvoiceMatch`, the bill locked before the match) with the policy rows its lines applied
and names each bill's result. It holds a bill whose source no longer allows its match (`MeSourceChanged`), or for an
exception that holds and that the match's lines did not record, and records it; a legacy match only for a source change.
A failure is recorded on the match and its stale date moved to now, so the others go first. No hold is released by the
match or the job.

**Legacy backfill.** `preview#LegacyMatches` and `apply#LegacyMatches` (`INVOICE_MATCH`): the organization's bills with no
applied match, linked only from unambiguous evidence: a line's billing links, else its receipts on one order line. Links
or receipts of another party, product or several order lines are ambiguous and recorded as `MeAmbiguous` exception lines;
a line with no evidence is not linked, and what the evidence does not explain stays unmatched; the match is partly matched
then, an exception for an ambiguous line, and each line keeps the policy row in effect. Bills are read in invoice order a
batch at a time with the matched ones left out (`afterInvoiceId`; the preview answers `lastInvoiceId`). Each bill runs
in its own transaction (`apply#LegacyMatch`); a failure is named and the others go on. No hold is placed.

## Payment terms and payment runs (P8)

**Payment terms.** `mantle.account.invoice.SettlementTermLine` keeps a term's portions as effective-dated rows with
audit-logged fields: the share of the total due (`portionPercent`), its days after the invoice date (`daysBasis`) and an
early-payment discount (`discountPercent` within `discountDays`). `mantle.ledger.SetupServices.store#SettlementTerm`
(`ACCOUNTING_ADMIN`) takes `lines`: portions adding up to 100, a discount ending on or before its portion is due; the
lines in effect end and the new ones start, and the term is due in its last portion's days. The seeded
`Net30Disc2Pct10` and `Net45Disc2Pct15` terms have their discount as a line. `get#Context` returns the lines in effect
(`termLines`).

**The due schedule (the contract aging, the workbenches, runs and settlement read).**
`mantle.account.invoice.InvoiceDueSchedule`, keyed by `invoiceId` and `scheduleSeqId` (`01`, `02`, ...), one row per
portion: `dueDate`, `amount` (rounded to the currency; the last portion takes what rounding leaves), `discountDate` (the
last day the discount may be taken) and `discountAmount` (empty without a discount); the dates are calendar days (type
date), the invoice's book day plus the line's days, compared day to day whatever the server's or the user's zone, with the `settlementTermId` and `settlementTermLineId` it came from. The
rows are not audit-logged: they are written once at issue and removed only on Resume Changes, both in the invoice's status
audit log, and Mantle's flow specs check the audit log's sequence.
- It is written once, when the invoice is issued: the `InvoiceIssuedDueSchedule` SECA calls `store#InvoiceDueSchedule`
  when an invoice becomes Finalized or a bill Approved. No row is written for a credit memo, an invoice without a date
  or with no total, or one that has its schedule. A term without lines in effect on the invoice date gives one row, the
  invoice's `dueDate` and total. A later term change never changes a written schedule. An issued invoice changed back
  for edits (Resume Changes) loses its schedule (`InvoiceResumedDueSchedule`, `clear#InvoiceDueSchedule`), and issuing it
  again writes the schedule of what it then is.
- `get#InvoiceDueSchedule` (a read of the invoice: its side's view permission or `ACCOUNTING_VIEW`) returns the rows with
  their day texts in the user's zone, whether each discount is open on a day (`onDate`, today by default; a discount is
  open through `discountDate`; `nextDueDate` is the next portion due on or after that day), and `discountAvailable`: the open discounts less prompt-payment
  credits already issued for the invoice (`creditForInvoiceId` with an `ItemPromptDiscount` line), at most its unpaid
  total. An invoice issued before P8, or not yet issued, gets the schedule its term gives, not stored.
- Readers in Mantle use `account/PaymentTerms.js` (`schedule`, `schedules`): `find#OpenItems` adds `discountAvailable`
  and `discountDateText` to invoice rows; payment runs select and pay by it.

**A discount taken within its date.** In `apply#Settlement` a prompt-payment discount (`ItemPromptDiscount`) with no
account, on an invoice whose schedule offers at least that amount on the accounting date, posts to the organization's
prompt-payment discount account: the `ItemPromptDiscount` item type account (`get#InvoiceItemGlAccount`), outgoing for
a customer invoice (521000000 by default), incoming for a bill (864000000). More than the schedule offers is refused
(`DISCOUNT_NOT_AVAILABLE`). Such a discount is issued by `create#InvoiceCreditMemo` with `linkToOriginal` and
`promptDiscount`: within the schedule on its date and today (the bill locked first), on the side's discount account only
(another account is `DISCOUNT_ACCOUNT_FIXED`; in a settlement it is a write-off), and within the original's credit cap, finalized as the organization's own credit with no
approval step, for the side's edit permission or `PAYMENT_EDIT`. Any other discount or write-off is P5's adjustment on an
explicit account; on a bill its credit is approved, so a user without `INVOICE_APPROVE` is refused at preview
(`ADJUSTMENT_APPROVAL_REQUIRED`). A payment run takes a bill's discount the same way (below).

**Payment approval.** `AccountingPolicy.paymentApprovalAmount` is the largest single outgoing payment, in the organization's base
currency, delivered without a second person. It is **off until an amount is set**; 0 asks an approval of every payment. It is set
and lowered as the policy's other controls are, with a reason and an audit row; raising or removing it also needs
`ACCOUNTING_SELF_APPROVAL` (`APPROVAL_AMOUNT_PERMISSION`), in a write of the policy's row too (`OrganizationPolicies.js`
`requireApprovalAmount`, `guardPolicy`), and a new organization's setup, or a copy of another's preferences (`clone#Preferences`), keeps the
amount it inherited where the source's is higher or none. An organization without accounting preferences of its own follows its parent's amount, and each change of it. Several payments
to one payee on a day are not added up in 0.1.0. The logic is `account/PaymentApprovals.js`:
- The `SecondPersonForPayment` rule on `update#Payment` refuses the delivery of a payment above the amount without its approval
  (`APPROVAL_REQUIRED`), whichever service delivers it and whoever calls, a system administrator too. A check gets no number and is not
  printed, a gateway is not asked and the ACH file leaves the payment out while it waits.
- `request#PaymentApproval` (`PAYMENT_EDIT`) sends the PaymentApproval notification to the organization's users holding
  `PAYMENT_RUN_APPROVE`. `approve#Payment` (`PAYMENT_RUN_APPROVE`, the version read) decides the payment's `AakPayment` approval on the
  one approval model, asked for or not, with the organization's rules for the kind. Who made the payment or changed what is approved,
  read from its audit log, does not approve it, unless `allowAccountingSelfApproval`, which marks the approval self-approved.
- The approval is of the amount, currency, type, parties, instrument and both payment methods with their details. A change of any of
  them, the payee's bank account included, ends it, as does taking a delivered payment back. Its date, reference and invoice may change.
- Another currency is compared at the day's rate; with no rate the payment needs the approval. When the amount is raised or cleared, a
  waiting payment goes on without approval only if the new amount covers it; an approval given stays.
- A refund above the amount stays promised with its approval asked for (`REFUND_AWAITING_APPROVAL`; a return's `REFUND_PENDING`), and
  `deliver#RefundPayment` (`PAYMENT_EDIT`) delivers and applies it once approved.
- Not held to the amount: a payment run's payments (the run is approved; below), payroll's paid by a pay period's own services, a
  transfer between the organization's own accounts, a settlement between two organizations, a credit to a balance the organization keeps
  for the payee, a payment recorded from a bank's line, and a gateway's refund to the method the money came from.
- A transfer's fee is a payment to another party, so one above the amount needs the approval and cannot be delivered with its transfer:
  the review refuses it (`TRANSFER_FEE_NEEDS_APPROVAL`). Transfer without the fee, and record the fee from the bank's statement line,
  which needs no approval as the bank has taken it, or as a payment of its own for another person to approve. With the amount 0 every
  fee goes this way. The bank's own fee is no exception, as who the bank is, is a field of the bank account.
- A payment run's payment goes by the run's approval while it pays what was approved: the supplier and the bank account of every bill it
  pays, in the run's currency, for no more than their amounts. One changed since then needs an approval of its own when it is above the
  amount, also after its bank file is cancelled and it is open again; one that is as the run made it does not.
- **Known limit:** payments that are each within the amount are not added up, so several to one payee need no approval. The payments
  list and the aging reports show them.

**Payment runs.** `mantle.account.payment.PaymentRun` (organization, the bank account paid from, ACH or check, currency,
due-through and pay dates, status `PrunDraft` → `PrunApproved` → `PrunExecuted`, or `PrunCancelled`; the execution's
operation key; the bank file; its approval is an `AakPaymentRun` approval of the one model at the version of its selection,
its total in `PaymentRunApprovalFact`, its creator and changers its contributors) and `PaymentRunItem` (a bill, its supplier
and the supplier's bank account, due and discount dates, open, discount and payment amounts, in the run or left out with
a `PaymentRunExclusion` reason, and at execution its payment and `PaymentRunResult`). `mantle.account.PaymentRunServices`
(logic in `account/PaymentRuns.js`; approving, executing and writing the bank file ask for a sign-in of the last five minutes, as a
change of a bank account and the operations of payroll do, mr-moqui
[Recent sign-in](https://github.com/moqui/mr-moqui/blob/master/docs/security/Recent-Auth.md#money)):
- `create#Run` and `select#Bills` (`PAYABLE_EDIT`): the organization's approved bills open in the base currency, due
  through the date or with a discount open on the pay date, at most 500. A held bill (`PrxHeld`, naming its holds), one
  in another open run (`PrxInOtherRun`) and, for ACH, one whose supplier has no current bank account
  (`PrxNoBankAccount`) are left out; a bill the user left out (`store#RunItem`, `PrxUser`) stays out. Selecting again or
  changing an item of an approved run sends it back to proposed.
- `request#RunApproval` (`PAYABLE_EDIT`): the PaymentRunApproval notification to the organization's users holding
  `PAYMENT_RUN_APPROVE`. `approve#Run` (`PAYMENT_RUN_APPROVE`): the revision, no held bill, and not the run's creator
  or one who changed its selection unless `allowAccountingSelfApproval`; it decides the run's approval through the engine at
  the version of the selection (bank, pay date, instrument, each bill's supplier account and amounts) with the total, and
  once every step of the organization's rules is approved marks the run approved and the notifications read (`waiting`
  till then). A change of the selection or of a supplier's bank details voids the approval (`ApvVoided`, its
  reason), and execution refuses a run whose approval no longer holds (`RUN_CHANGED`).
- `execute#Run` (`PAYMENT_EDIT`, an operation key): a completed execution under the key is answered first from its
  `PostingOperation` (type `PaymentRunExecute`); another key is refused while the run's claim (`executeOperationKey`)
  holds it, and the same key resumes an execution that stopped. A pay date in the past is refused. `claim#RunExecution`
  checks the approved version in its own transaction. Each supplier is then paid in its own transaction
  (`pay#RunSupplier`, the run locked first, so a supplier is never paid twice): its bills locked, holds, approval, open
  amounts, discounts and the supplier's bank account read again; one payment through `create#Payment`
  (`PtInvoicePayment`) is the supplier's instruction identity. The run is executed only when every payment it made is
  applied; otherwise it stays approved with `executionMessage`, and `get#Run` offers the claim's key to resume
  (`canResume`). Until applied, a run's payment holds its bills out of other runs: selecting, putting a bill back
  (`store#RunItem`) and paying it are refused while another run holds it (`RUN_ITEM_IN_OTHER_RUN`); a supplier that
  failed in an unfinished run releases its bills. An ACH run's bank account needs its
  NACHA fields (`BANK_ACCOUNT_NACHA_MISSING`). A check is numbered (`assign#BankAccountCheckNumber`), delivered and applied; an ACH
  payment is authorized. An ACH payment that no longer pays into the account the run was approved with, or whose account the
  supplier ended since, is left out of the file and its bills say so, as is one that waits for a second person's approval or that the
  file cannot carry; `release#LeftOutPayments` (`PAYMENT_EDIT`) cancels them, the same key finishes the run and the bills go in another. A supplier that fails has its reason on its bills, and the others keep their payments.
  `generate#RunFile` then writes the bank file once in its own transaction (`write#RunFile`): `generate#NachaFile` for
  ACH, which delivers the payments, or `generate#PositivePayFile` for checks when the bank account has a format, each
  with `paymentIdList` so the file holds the run's payments only; the delivered ACH payments are applied, each on its own
  (`apply#RunPayment`). Asking again (`generate#RunFile`, `get#RunFile`) gives the same file. After
  `cancel#PaymentMethodFile` the run has none: its payments are authorized again and keep their posting and applications.
  Asking for the file then writes nothing and says who cancelled it and when (`cancelledText`), and the execution is not resumed
  (`BANK_FILE_CANCELLED`) until `write#NewRunFile` wrote another (`PAYMENT_EDIT` and `PAYMENT_RUN_APPROVE`, a recent sign-in); delivering
  the payments again posts nothing more. A NACHA or Positive Pay file made from the bank account, by a person or a job, leaves the
  payments of that new file out too, with a warning that names the run (`withoutCancelledFiles`); a job leaves out every payment of a run
  whose file was cancelled, as an approver sends those that the run's new file does not take. Any NACHA file leaves out a payment
  whose payee's account, or whose payer's for a debit, has ended by the entry day or is another party's (`endedAccounts`); an order's
  payment is debited from, and its refund paid to, whoever may pay for the order's part (`OrderNotes.js` `payersOf`). A bank's return of one meanwhile
  reverses and unapplies it as it does a delivered one, but a gateway's refusal of a payment it was asked about reverses nothing. A
  payment of such a file whose supplier changed the account goes, given the current account, in a file made from the bank account, as does
  one dated after the run's pay date since, or given another bank account or instrument (`fitsRunFile`), also
  while its run is open. `get#Run` and the execution name the payments that are in no bank file (`unsentText`). A file that the bank has as
  far as the system knows (a payment confirmed, declined or answered by the bank) is not cancelled (`BANK_HAS_FILE`). A file with a payroll-origin
  payment is read and sent with `PAYROLL_VIEW` (`PayrollOrigin.js` `requireFile`), the run's or the bank account's
  (`get#PaymentMethodFileText`, `produce#PaymentMethodFileSystemMessage`); one a user makes from the bank account holds the
  payments they read. A run never locks its
  organization: the postings and applications its payments make lock it in their own transactions.
- A run's discount is a prompt-payment credit (`create#InvoiceCreditMemo` `promptDiscount`, above), applied to the bill
  (`apply#InvoiceToInvoice`) before the payment.
- `void#RunApproval`: SECAs on `update#BankAccount`, `create#BankAccount` and `delete#PaymentMethod`. Mantle copies a
  changed outside party's bank account to a new payment method, so the change is found by the supplier: an open ACH run
  that pays the supplier into an account ended by its pay date, or that is no longer the one the run would choose (a payroll
  payee's payroll account first), takes the current one, and an approved run goes back to proposed with the reason (D26). A card's
  change, an account no bill of the run pays into, and a check run void nothing.
- `import#RunReturn` (`PAYMENT_EDIT`): the bank's NACHA return file through `import#NachaReturn`, which skips a payment
  already declined. Whatever imports a return, a delivered run payment that becomes Declined has its bills marked Returned
  with the bank's reason and the run's discount credits on them cancelled (the `RunPaymentReturned` SECA,
  `mark#RunPaymentReturned`, once).
- `get#Run` (`PAYABLE_VIEW`, `PAYMENT_VIEW` or `ACCOUNTING_VIEW`): the run and its bills with display text and masked bank
  accounts, and what the user may do. `cancel#Run` (`PAYABLE_EDIT`) cancels one not executed.

**Bank returns (F32).** A delivered payment that becomes Declined (a NACHA return) is unapplied (`PaymentUnDeliverCleanup`,
now before the reversal) and its posting reversed (`PaymentUndeliverReverGlPost`), as an undelivered one is;
`void#Payment` leaves a declined payment declined.

## Banking (P9)

`ReconciliationServices` holds the bank side, on the existing bank lines (`PaymentMethodTrans`): a statement session
links them, it does not copy them. Each new service checks the bank account's organization and the user's authority
through `check#BankAccess`: reading bank lines needs `BANK_RECONCILE`, `ACCOUNTING_VIEW` or administration, changing
them `BANK_RECONCILE`, and a deposit `PAYMENT_EDIT` with `PAYMENT_VIEW`. Callers of the older services
(`create#`/`update#`/`reconcile#`/`unreconcile#`/`noReconcile#PaymentMethodTrans`, `match#PaymentMethodTransUnmatched`)
check `check#BankAccess` first; those services keep running for the statement message consumers.

- **Line identity.** A bank line's key (`fitId`) is the bank's FIT id in OFX, and a source-row key in BAI2 and CSV
  (a hash of the row and its occurrence in the file), so a file imported again adds nothing (F33).
  `account/BankReconciliation.js` reads the three formats; `import#BaiVersion2` and `import#OfxVersion1` use it and
  skip known lines.
- **Statement import.** `preview#CsvStatement` shows a CSV with its column mapping. `review#StatementImport` keeps a
  `StatementImport` with each row new, a duplicate or rejected with its error, and refuses a file of another account;
  `get#StatementImport` reads it and `commit#StatementImport` creates the new lines, each in its own transaction, and
  updates the statement balance. A second commit answers the first.
- **Matching.** `find#BankLines` pages a bank's lines (or the organization's open ones) with their state, the session
  that cleared each and, on request, a suggestion. `find#BankLineCandidates` lists the payments, deposits and ledger
  entries of the same bank, direction and amount near the line's date, and `reconcile#BankLine` reconciles one of them
  through `reconcile#PaymentMethodTrans`. `match#PaymentMethodTransUnmatched` now reconciles only a line with one
  possible match. `reconcile#`, `unreconcile#` and `noReconcile#PaymentMethodTrans` refuse a line a finished session
  cleared (`check#BankLineOpen`); `noReconcile#` records its reason (`noReconcileReason`).
- **Rules.** `BankMatchRule` matches a line's text, direction and amount and suggests a party's payments.
  `store#Rule` adds, changes or ends one (audit-logged fields); `test#Rule` previews a stored or draft rule on the open
  lines; `apply#Rules` reconciles only a line one auto-apply rule matches alone with exactly one payment.
- **Sessions.** `create#Reconciliation` starts a `BankReconciliation` for a period that overlaps no other session of
  the bank, opening at the last finished closing balance. `store#Reconciliation` changes its reference and closing
  balance and clears or unclears lines (`BankReconciliationLine`, keyed by the line, so one session clears a line);
  a cleared line is in the period and matched, or excluded with a reason. `finish#Reconciliation` needs every line
  of the period cleared and a zero difference; `get#Reconciliation` gives the figures.
- **Controls.** `reconcile#BankLine` takes, under the line's lock, only a candidate of an open line; a payment on a
  finished statement's line stays there. A payment two lines match goes to neither (`apply#Rules`,
  `match#PaymentMethodTransUnmatched`). Statements follow one another, each starting the day after the previous one
  once it is finished; no line is added, imported or moved into a finished period (`check#BankLineDay`).
- **Stored value.** `FinancialAccountServices.record#FinancialAccountMovement` is a finance user's own deposit,
  withdrawal or adjustment, refused when its transaction does not post; the movement services orders and payments call
  keep their automatic posting.
- **Deposits.** `PaymentServices.find#DepositReceipts` and `create#DepositSlip` group delivered receipts into this bank
  account into one `PaymentDeposit` (`Payment.paymentDepositId`, under an operation key). The deposit's one bank line
  reconciles them all (`PaymentMethodTrans.paymentDepositId`), and a second line for it is refused.

## Collections, credit and recurring invoices (P10)

**Order holds (CX-ORDER-HOLD).** `mantle.order.OrderHoldReason` names why an order (or a part) is on OrderHold: its type
(`OrderHoldType`: Credit, Change, Purchase, Manual, each with the permission that releases it as its enumCode), the record
that caused it, who placed it and when, and who released it, when and why. `OrderServices.hold#Order` writes a reason and
moves the order (or the part named; a part when the order has several) to OrderHold (reservations stay; a Credit reason is
placed only by the credit policy, the other types need their type's permission); `release#OrderHold` (the type's
permission and a comment) releases one reason and returns the order and its parts, or the reason's part, each to its own
status before the hold (`holdReturnStatusId`), only when no other reason is open on it, so an order held before its
approval is placed again and its approval runs its checks, and a part approved on its own stays approved. A hold of the whole
order leaves its parts sent, completed or cancelled as they are, and so does its release; an order with no other part is not
held (`ORDER_HOLD_STATE`).
Neither checks the organization: their callers do. Nothing uses OrderBeingChanged.

**Credit (AC-11).** `mantle.account.billing.CustomerCreditPolicy`: an organization's policy for a customer, or its default
(no customer), as effective-dated rows with audit-logged fields (limit in its currency, most days overdue, warn or hold).
`mantle.account.CreditServices` (logic in `account/Credit.js`):
- `store#Policy` (`ACCOUNTING_ADMIN` or `CREDIT_HOLD_RELEASE`) and `store#Defaults` (`ACCOUNTING_ADMIN`; the policy's currency is the organization's base
  currency unless given): the row in effect
  ends and the next starts, unless nothing changed; `ended` ends it.
- `evaluate#OrderCredit` (no permission; `allow-remote` false): the order's sales parts awaiting approval (Placed or
  Processing; an approved, held or completed part is never checked) against the customer's policy, else the default, part
  by part. Exposure is the unpaid issued invoices and the open orders not yet invoiced (part totals less
  OrderItemBilling), less unapplied payments and the payments authorized on those orders while open, each summed in a query
  (`CreditOpenOrderSum`, `CreditOrderBillingSum`, `CreditPaymentSum`); over the limit, or an invoice portion more days past
  due than allowed (its due schedule less what was applied, `ledger/Aging.js` `pastDue`), gives the policy's action; an
  order in another currency and an overdue check that could not read every unpaid invoice are reasons. A part released by
  a credit decision that has not expired passes while the exposure is not above the decision's; an organization without any
  policy is answered by one count. With `placeHold` a Hold result places a Credit hold and sends `CreditHoldRelease` to the organization's users holding
  `CREDIT_HOLD_RELEASE`. No policy, a purchase order or an order between internal organizations passes.
- It runs inside `OrderServices.approve#Order` (a Hold result holds the order instead, `creditHeld`; a Warn result
  approves with `creditWarning`; an order with an open hold reason is refused, `ORDER_HOLD_OPEN`, which
  `check#OrderPreApprove` also warns of) and as the `OrderPreApproveCredit` SECA (`service/AccountingCredit.secas.xml`) on `check#OrderPreApprove`, adding its warning,
  which stops `autoApprove#Order`; `autoApprove#Order` passes `approving`, so only then is the hold placed.
- `release#CreditHold` (`CREDIT_HOLD_RELEASE`; a reason; a part for an order held by part): an approval of the hold in
  the one approval model (kind `AakCreditHold`, asked by the hold and decided by the caller at once; the order's enterer
  and placer do not release it unless `allowAccountingSelfApproval`), its decision standing until `expireDate` (a past
  expiry refused) and `CreditHoldRelease` keeping the exposure and limit it was made on; then `release#OrderHold`; the
  notifications are marked read, and an order back in Placed goes through `autoApprove#Order`. The credit check passes
  an order while a release of one of its holds still holds (`Approvals.js holds`) and the customer's exposure is not above
  the one it was made on, whoever asks: an approval, the automatic approval, an edit or a change.
- `get#CustomerCreditStatus` (`CUSTOMER_CREDIT_VIEW`): the policy in effect and its history, the exposure by part, what is
  left, the open credit holds and the decisions.

**Collections (AC-10).** `mantle.account.CollectionServices` (logic in `account/Collections.js`):
- `record#Activity` (`RECEIVABLE_EDIT`): a contact done now (a WorkEffort call, email or to-do on the customer's record,
  with a `CollectionActivity` row of the organization and its outcome) and an optional next action assigned to the
  collector, which reaches their Today. The Disputed outcome marks the invoices named (`Invoice.disputedDate`,
  `disputeNote`); Dispute resolved clears them.
- `store#Promise` (`RECEIVABLE_EDIT`): `CollectionPromise`, an amount by a day with the invoices it covers, or its
  cancellation. `get#CustomerCollections` (receivable read) gives the activities, next actions, promises with their
  state (kept by the customer's payments received from its making through its day, broken when the day passes first)
  and the disputed invoices.
- `store#Level` (`ACCOUNTING_ADMIN`): `DunningLevel` as effective-dated rows (days overdue it starts at, days before the
  same customer gets it again, its EmailTemplate, whether disputed invoices are left out).
- `preview#Dunning` (`RECEIVABLE_EDIT`): a `DunningRun` as of a day with a `DunningNotice` per customer and currency at
  the level of its most overdue invoice that is not disputed (each invoice's past-due portions of its due schedule, as the
  aging reads them, as of the run's day; a notice of the same key, organization, customer, currency and level, sent
  within the cadence is left out), and the invoices left out with the reason (`DISPUTED`,
  `COVERED`, `PROMISED`, `RECENT_NOTICE`); more than 2,000 overdue invoices are named (incomplete).
- `send#Dunning` (`RECEIVABLE_EDIT`, an operation key): each notice not yet sent marked sending (`DntSending`) in a
  transaction of its own, then prepared in its own (`prepare#DunningNotice`: its invoices read again, those disputed
  since left out unless the level includes them, its recipients checked, the reminder rendered from
  `template/account/DunningNotice.html.fancy`), then sent through the level's template (`MANTLE_DUNNING_EMAIL` by
  default). A failure before the email or an email not sent is failed with its reason, and sending again sends only
  those; an exception during or after the email call leaves the notice sending (`SEND_UNKNOWN`), never sent again on
  its own. `resolve#DunningNotice` (`RECEIVABLE_EDIT`, a note) settles such a notice as sent or failed.
  `get#DunningRun` reads a run. `send_SalesInvoicePastDueEmails` stays paused.

**Recurring invoices (AC-09).** `InvoiceSchedule` (a template invoice, interval, first and last day, next day, term,
state) and `InvoiceScheduleOccurrence` (one period by day: its invoice, or why it failed). `RecurringInvoiceServices`
(logic in `account/RecurringInvoices.js`): `store#Schedule` (the side's edit permission; a change applies to the periods
not made), `preview#Period` (the side's view), `generate#Invoices` (the side's edit permission; one period in its own
transaction, `generate#Occurrence`, which locks the schedule, reads its state again and answers a made period's invoice; a draft has
every template line but its calculated tax, each with its number, parent, adjustment flag, tax authority and day, and
no reference number), `record#OccurrenceFailure`
(with one `RecurringInvoiceFailed` notice for the period to the side's billers) and `run#Schedules`, the `generate_RecurringInvoices` job (nightly;
at most 12 periods a schedule a run). Drafts only.

**Aging (AC-12).** `LedgerReportServices.run#Aging` (report read or the side's view; an organization the user works in):
each invoice open on the day (issued by then, less what was applied by then, `InvoiceWorkflowLib.totalsMany`), each
portion of its due schedule (`PaymentTerms.schedules`) in the bucket of its days past due, or with `ageBy` invoiceDate its
open amount by the days since its invoice day; by party and currency (another user's personal contact under its ID, an
invoice with no party under none), each with the party's payments unapplied on the day and the balance due net of them;
the totals of each currency; and, for one party or with `detail` Y, each invoice's row with its buckets, a page of up to
500. Calendar days compared in JavaScript (`ledger/Aging.js`). More than 5,000 open invoices give `complete` false with
`incompleteReason`. Marble's AR Aging Summary and Invoice Aging Detail are this service (Big-Reviews1 3.2).

**Overdue (Big-Reviews1 1.12, 3.1).** One rule, `Aging.js` on `pastDue`: an invoice is overdue when a portion of its due
schedule was due before its organization's today and is unpaid, so not on its due day, and by an earlier instalment
though its due date is later; one with no due date by its accounting (or invoice) day; a credit never. `overdueNow` answers it for invoices read (Payables' supplier summary, Projects' chips),
`overdueCondition` for a list and its count (the Overdue queues of Receivables, Payables and Marble's Find Invoice).
`CollectionServices.find#CollectionWork` is the collections work list over it, grouped by customer and currency, as
dunning and the credit check age. `InvoiceAgingSummary` is fixed (F36): H2's day
sign, the last bucket from 4×periodDays+1 and no party role joins.

## Period close (P11)

`CloseServices` (logic in `ledger/PeriodClose.js`) closes an organization's fiscal period on Mantle's close.

- **Checklist.** `get#Checklist` gives the period's dates and order (ended, previous and child periods closed), then
  each `PeriodCloseCheck` enumeration in order: its service (enumCode, implementing `define#CloseCheck`) finds the
  period's items for the organization and the organizations that roll up to it, each naming the record that resolves
  it (`recordKind`, `recordId`, `text`, `detail`), and optionIndicator Y makes its items block. Mantle's rows
  (`check#StandardClose`): unposted transactions, the error journal (with each failure code), unbalanced transactions,
  unposted invoices, bills and payments, bank lines not on a finished statement, missing rates (all blocking), bills
  on hold, stock movements that posted nothing, open WIP on completed kit and repack work, and unposted project time.
  Each check runs in its own transaction; one that fails is unavailable and blocks. Another source adds a row with an
  enumeration and its own service.
- **Close.** `close#Period` (FISCAL_CLOSE; operation key) runs the checklist again under the period's lock and refuses
  `CLOSE_BLOCKED` naming each blocked row; then the run as CrnClosing, `close#FinancialTimePeriod` (now joining the
  caller's transaction and counting only the organization's and its rollup children's unposted transactions), the
  period's `GlAccountOrgTimePeriod` rows of the organization and of each organization that rolls up to it, computed from
  the posted entries and stored (every account with a posting before or in the period), for a fiscal year each one's
  `create#PeriodCloseAcctgTrans` to its own net income account (every closing entry posted, or the close rolls back) and
  the rows again, the later periods' existing rows carried forward, and the run closed with the checklist it passed.
  Closing entries are booked on the year's last day. With the posting guard on only that close's own closing entries
  pass the year's closed-period check (`post#AcctgTrans` `closingTimePeriodId`, checked against the closing run), never
  a lock, and FISCAL_CLOSE is asked of them; journal drafts, templates, instances and reversals refuse closing types
  (`CLOSING_ENTRY`), and `post#ReverseAcctgTrans` refuses to reverse a closing entry.
- **In the background.** `start#PeriodClose` is what a page calls: it refuses at once what can be told at once
  (`CLOSE_BLOCKED`, `PERIOD_CLOSED`, `CLOSE_RUNNING` while a close of the period, or for a year of a period in it, runs,
  `YEAR_CLOSING` while its year's does), keeps a run in CrnRequested and
  hands it to `run#PeriodClose`, which closes the period, or a whole year period by period, as the user who asked. A run
  that did not close is CrnFailed with the reason (`failureMessage`); a notification on the topic `PeriodClose` tells the
  user how it ended. The run names the server that has it: when that one has started again since, or is a member of the
  cluster that is not live by the framework's own rule (three times `service-facade@scheduled-job-check-time` without a
  heartbeat, by the database's clock; three minutes as shipped), the run is lost and the close may be asked for again. The
  job `end_LostCloses` marks such a run failed every five minutes and tells the user. That another member started
  again before that time was over, only that member can see: such a run ends when the job next runs there, else once it
  has said nothing for 60 minutes, as any run does, and until then the period cannot be closed again from the others.
  A run that has ended closes nothing more: a year's close locks
  and checks its run before each period, and each period checks it again, and counts itself in it, in its own transaction,
  so a server that was only silent stops there and the run says how many periods it had closed. `get#CloseState` says
  whether a run has ended, for a page that waits for it. How a run is taken, kept, ended and found lost is
  `record/RequestedRuns.js`, which the other long work people ask for shares (`record/BackgroundRuns.js`,
  `mantle.record.BackgroundRunServices`): a cost repair (`start#Run` with the kind CostRepair) among it.
- **Reopen.** `reopen#Period` (FISCAL_REOPEN; a reason) calls `reopen#FinancialTimePeriod`, which refuses while the next
  or the parent period is closed, and marks the close run reopened with who, when and why.
- **Invoice reconciliation.** `LedgerReportServices.run#InvoiceReconciliation` (report read; the organization's own
  period): documents whose open amount differs from their receivable or payable postings, payments whose applied amount
  differs, unposted and unbalanced transactions, receivable or payable postings without an invoice, applications of the
  period to later invoices, and the aging's open total (summed in the query) against the ledger balance at the period's
  end. Each list is checked up to `listLimit` (500) documents or transactions; a longer one is reported in
  `incompleteChecks` with `complete` false.

## Period runs and project cost (P11)

- **Contract.** A `PeriodRunKind` enumeration names its calculation service (enumCode, `PeriodRunServices.define#RunCalculation`:
  one result per source with its amount and accounts, or a failure) and its posting service (optionValue,
  `define#RunPosting`). `preview#Run` (ACCOUNTING_GL_POST; an open period of the organization) stores an
  `AccountingPeriodRun` with its `AccountingPeriodRunResult` rows and a version, superseding the kind's earlier preview
  of the period; a calculation that fails is a failed run. `get#Run` reads one; `post#Run` (operation key) calculates
  again, refuses a changed version (`RUN_CHANGED`) and lets the kind post, then marks the run posted, partly posted or
  failed; a kind posts each result in its own transaction, so `post#Run` locks only the run. Logic in
  `ledger/PeriodRuns.js`.
- **Project cost.** `OtherAutoPostServices.post#WorkEffortCost` (logic in `ledger/ProjectCosts.js`), with
  `AccountingPolicy.projectCostPostingEnabled` (off by default; `store#Preferences` sets it): the time of a
  project's work at the entry's cost rate (its vendor rate, else its RateAmount), debiting `GatProjectLaborCost` and
  crediting `GatLaborClearing`, with the project on the `AttWorkEffortCost` transaction. Each time entry's
  `PostingOperation` (`wec:` and its id) lists its transaction lines; what should be posted (the cost while the week is
  approved) less what was posted posts on today's book day (or a run's). `approve#Timesheet`, `reopen#Timesheet`,
  `store#TimeEntry` and `delete#TimeEntry` (which reverses the entry's cost first) call it. The default clearing
  account is the employee wage expense payroll's earnings post to (631100000), so the reclass moves approved project
  time out of wage expense. Production work (no project) and an outside vendor's time are not posted. A failed posting goes to the
  error journal, and its entries wait until it posts. The project cost period run (`PrkProjectCost`,
  `calculate#` and `post#WorkEffortCostRun`) posts what is missing for a period.
## Fixed assets (P12)

`AssetBookServices` (logic in `ledger/FixedAssets.js`, beside Products' revaluation in `AssetBooks.js`) keeps an
organization's asset books on Mantle's Asset and AssetDepreciation. The organization is the asset's owner; a book day in a
closed fiscal period of it (or one it rolls up to) is refused (`PERIOD_CLOSED`); each write takes an operation key and a
retry answers the first.

- **Classes.** `FixedAssetClass` is an organization's dated versions of the book defaults of one `AssetClass`
  enumeration value: useful life, residual percent, book and tax methods, and the asset, accumulated depreciation,
  expense, gain and loss accounts (empty: the asset type's). `store#Class` (ACCOUNTING_ADMIN; a reason, audit-logged)
  starts a version and ends the one it replaces, or ends one, and refuses overlaps (`CLASS_OVERLAP`).
- **Book events.** Each writes an `AssetBookEvent` (create-only) with its posted transaction, accounts and the basis
  before and after it. `capitalize#Asset` (ACCOUNTING_GL_POST) adopts the class version of the in-service day for what
  is not given, writes the basis on the Asset (class, `acquiredDate`, cost, residual, method, `expectedEndOfLife`) and
  the accounts as the asset's own `AssetTypeGlAccount` row, and posts `AttCapitalization` from the offset account given
  (else Unreceived Fixed Asset) for an asset not received (a received one is reclassified only when the class's asset
  account differs; one whose receipt has not posted is refused). `adjust#AssetBook` changes cost (posted
  `AttAssetBookAdjust` against the same clearing), life and residual from a day forward. `dispose#Asset` (scrap or sale;
  refused while a month before it is not depreciated, `DEPRECIATION_DUE`) posts `AttAssetDisposal`: cost and accumulated
  depreciation out, proceeds to the asset's Unissued Fixed Asset account, the gain or loss, and ends the asset's life on
  the day. `reverse#AssetBookEvent` reverses the asset's latest event in force (`post#ReverseAcctgTrans`) and restores
  its basis; a capitalization or adjustment that depreciation used is not reversed (`EVENT_DEPRECIATED`).
  `repair#AcquireCost` (ACCOUNTING_ADMIN; a reason) is the audited data repair over
  `AssetServices.update#AssetAcquireCost`, refused while any posting of the asset is in a closed period (F39) and on a
  capitalized or disposed asset. `get#AssetBook` reads an asset's book for a user with GL posting, report read or
  finance administration in its organization.
- **Depreciation.** The `PrkDepreciation` period run kind (fiscal months): `calculate#DepreciationRun` gives the month's
  amount (`calculate#FixedAssetDepreciation`) of each fixed asset with a method, in service by the month's end, not
  disposed by it and without depreciation for it, or why it cannot be computed; `post#DepreciationRun` posts each ready
  asset in its own transaction through `post#AssetPeriodDepreciation` over `calculateAndPost#FixedAssetDepreciation`,
  refused (rolling back the transaction and its row) when it did not post or its amount changed from the run's. Disposed
  assets, and assets a posted invoice sells (whose posting now ends their life), are left out.
  `post#FixedAssetDepreciation` records no depreciation row or amount for a transaction that did not post, and deletes
  that transaction (F38, F260). `preview#Depreciation` (a class or assets), `get#DepreciationPreview` (each asset's
  cost, residual, depreciation before, the month and the net book after) and `post#Depreciation` are the screen's calls
  over `PeriodRunServices`.
- **Seed.** `10-seed/Accounting.xml`: the event types (`AbeCapitalize`, `AbeAdjust`, `AbeDispose`, `AbeReversal`,
  `AbeCostRepair`), the disposal types, the two transaction types and the run kind. DefaultSettings assigns the fixed
  asset accounts its type mappings name (F250).

## Tax (P14)

`mantle.other.TaxServices` with `other/SalesTax.js` (the calculation) and `other/TaxStatements.js` (statements). The
first release has local sales tax and the US 1099 data.

- **Rates.** `TaxAuthorityRate` is active, keyed to `TaxAuthority` by `taxAuthorityId`: a dated row per version, with
  the rate type (`TarSalesTax`), the collecting organization, an optional store and product category, minimums and
  whether shipping is taxed. `store#Rate` (`ACCOUNTING_ADMIN`) starts a rate, a new version of one (ending the one it
  replaces) or its end, and refuses an overlap of the same authority, type and scope. `store#Authority`
  (`ACCOUNTING_ADMIN`) writes the authority with the organization's tax account (`TaxAuthorityGlAccount`) and nexus and
  registration (`TaxAuthorityParty.isNexus`, `partyTaxId`); a change of these ends the row in effect and starts a new
  one. An authority, and a rate for every organization, are shared: only a system administrator changes them
  (`AUTHORITY_SHARED`, `RATE_SHARED`). The organization's gateway is a preference (`store#Preferences`).
- **Calculation.** `calculate#SalesTaxLocal`, the `LOCAL` gateway, taxes an item for each authority whose geo is one of
  the destination's (else the origin's), where the organization (or one it rolls up to) has nexus, at the most specific
  rate in effect on the tax date (category, then store, then organization). A discount of the whole sale is spread over
  the taxed lines in proportion to their bases. A product line is taxable unless
  it or its product says not; another line only when `taxableFlag` is Y; shipping when the rate says so. A customer
  exempt in the authority (`TaxAuthorityParty.isExempt`) gets an explicit zero with its reason. It refuses a taxed sale
  without a destination (`TAX_ADDRESS_MISSING`), an authority with nexus and no rate in effect (`TAX_RATE_MISSING`)
  and two rates of one scope (`TAX_RATE_AMBIGUOUS`). An organization with no sales tax nexus gets no results, so
  Mantle's order flows are as before. The `calculate#SalesTax` interface gained the store, tax date, currency,
  destination geos and an item's `taxableFlag`, and its results the rate version, base, rate, unrounded tax, rounding
  and exemption.
- **Invoices.** `calculate#InvoiceSalesTax` writes a draft sales invoice's `ItemSalesTax` lines under the taxed items
  through its store's gateway, else the organization's (`AccountingPolicy.taxGatewayConfigId`), each with its
  authority, rate version (`InvoiceItem.taxAuthorityRateId`), base (`taxableAmount`), rate (`taxPercentage`) and
  rounding (`taxRoundingAmount`), marked `taxCalculated`; the same results leave the lines as they are. It skips an invoice billed from orders,
  whose tax came with the order. `change#InvoiceState` runs it before a sales invoice is finalized or approved, so a
  tax refusal refuses the change, and removes the calculated lines when an invoice goes back to draft. A tax line
  posts to the organization's account for its authority (`get#InvoiceItemGlAccount` with `taxAuthorityId`), else the
  item type's.
- **Statements.** `find#SalesTaxLines` reads an authority's tax lines on the organization's issued sales invoices
  dated in a period; `create#SalesTaxStatement` (`TAX_STATEMENT_EDIT`) makes a `TaxStatement` on the
  `LocalSalesTaxReturn` form with the taxable sales, tax and line count. `run#Vendor1099Statements`
  (`TAX_STATEMENT_EDIT`) makes the 1099-MISC data of a year for each vendor the organization paid who is registered
  with the authority and not exempt, from the year's payments applied to the vendor's invoices
  (`create#Vendor1099MiscStatement` with `itemTypeTotals`); a vendor without a taxpayer number or address, or with a
  statement for the year, is named with its reason. `export#Statement` (`TAX_STATEMENT_EDIT`) gives the CSV data with
  its format version and records the export; a sales tax statement whose invoices changed since is refused, and an
  exported statement is not deleted (`delete#TaxStatement`). `simulate#SalesTax` explains a sample sale.

## Valuation and landed costs (P13)

`InventoryReportServices` (logic in `product/InventoryValuation.js`) values stock for Accounting, and
`AssetBookServices` (logic in `ledger/AssetCosts.js`, beside Products P9's revaluation in `ledger/AssetBooks.js`) posts
landed costs and repairs cost data. Every read checks Accounting's report read in the organization.

- **Valuation.** `run#InventoryValuation`: the organization's inventory through a day, by asset (up to 5,000; else
  incomplete), at each asset's cost on that day (its current cost, back to the cost before each later revaluation or
  landed cost), by product, beside the posted net of its inventory accounts (the `GatInventory` default and
  every inventory `AssetTypeGlAccount` of the organization chain) for that product, with the totals of stock, inventory
  and WIP accounts and their difference; entries without a product are a row of their own. The exceptions are receipts,
  issues and count variances whose posting result is `AtrNoAcquireCost`, `AtrNoAcctgPreference` or `AtrPostingFailed`,
  zero-cost receipts, and stock postings unposted in the error journal; open WIP by run is the stock issued to a work
  effort less what its receipts took out, at current cost. A revaluation or landed cost moves the stock and the inventory
  account by the same amount, so they still agree after one.
- **Stock transactions.** `run#StockTransactions`: a fiscal period's (the organization's own) or dates' receipts, issues
  and count variances with their source, cost, value and posting result, and each kind's totals; up to `listLimit` of
  each kind, else reported incomplete.
- **Product360.** `get#ProductAccounting`: a product the organization owns or holds, its stock and value beside its
  inventory balance, its approved standard costs and book events, recent movements, current prices only with
  `PRICE_VIEW`, and its `ProductGlAccount` and `ProductCategoryGlAccount` rows; the mappings are written by
  `SetupServices.store#PostingDefault` (finance administration).
- **Landed costs.** `get#LandedCostSources`, `preview#LandedCost` and `post#LandedCost` (`ACCOUNTING_GL_POST`). A charge
  is a posted bill's line of the `EngItemsLandedCost` group (`ItemShipping`, `ItemFee`, `ItemMiscCharge`) without a
  product, credited to the account the bill's posting debited for it. It is spread over posted inventory receipts of
  the organization by quantity, value (at the receipt date's cost), weight (`Weight`, else `ShippingWeight`) or volume;
  each share splits by the receipt's stock still on hand (also in the assets a revaluation split it into, a move put it
  in, or a transfer shipment received at another facility of the organization; each asset once), which raises that
  asset's cost from the accounting date (an `AbeLandedCost` book event; the shares of one asset summed), and what already
  left, which goes by issue kind to the asset type's issuance account (cost of goods sold) or `GatProductionVariance`
  (issued to work). The inventory posts quantity × the unit change at the cost's four decimals; the rest of the share
  goes to cost of goods sold, so the stock and the account move alike. The preview's
  `inputHash` covers the line, receipts, stock and accounts; the post locks the organization, the bill and the
  assets, refuses a stale preview, findings, a line already allocated (`ALREADY_ALLOCATED`, checked after the operation
  key's earlier answer) and an account not active for the organization, posts one `AttLandedCost` transaction and keeps
  a `LandedCostAllocation` row per receipt.
- **Cost data repair.** `repair#ProductAcquireCost` (`ACCOUNTING_ADMIN`; reason; operation key): the organization's
  inventory assets of a product (and facility) get the cost through `AssetServices.update#AssetAcquireCost`, which
  reposts their history, only when every posted transaction of those assets is in an open period and they have no
  revaluation or landed cost events (`BOOK_EVENTS`, naming the transactions to reverse first); each change is an
  `AbeCostDataRepair` event. Mantle's `update#ProductAcquireCost`, which a person calls
  with `ACCOUNTING_POSTED_EDIT` for the assets of their organizations, has none of these checks and is not called.
- **Scrap by reason.** `post#PhysicalInventoryVariance` posts a count variance to the organization's
  `VarianceReasonGlAccount` for its reason, then, for a scrap reason (`enumCode` scrap: `InVrScrap`, `InVrExpired`), to
  the asset type's `scrapGlAccountId`, and otherwise to found or shrinkage by sign as before.
- **Close.** `check#ValuationClose` adds two non-blocking `PeriodCloseCheck` rows: receipts of the period without a cost
  basis (`PccReceiptCostBasis`; no acquire cost or posted at zero; `PccStockPostings` no longer lists those receipts),
  and the difference between stock and the inventory accounts at the period's end for each organization of the close
  (`PccValuationTieOut`).
- **Manufacturing's cost close** has its GL account types seeded: `GatLaborApplied`, `GatOverheadApplied`,
  `GatOutsideProcessAccrued` and `GatProductionVariance` (no DefaultSettings default: each organization maps them).
  `mantle.ledger.ProductionCostServices` (`ProductionCostClose.js`, impl-manufacturing P15) posts it: the effective-dated
  `ProductionAllocationPolicy` (`store#AllocationPolicy`, `ACCOUNTING_ADMIN`), `preview#CostClose` (`ACCOUNTING_GL_POST`
  or `PRODUCTION_COST_POST`: the events awaiting the close absorbed by cost component, overhead per work-center hour or
  of labor, scrap, the co-product split and the residual to variance; adjustment mode after the close) and
  `post#CostClose` (`PRODUCTION_COST_POST`: one `AttManufacturing` transaction, a `ProductionCostAllocation` per line,
  the run closed through `transition#ProductionOrder`), with the `PccProductionWip` and `PccProductionCostClose`
  checklist rows (`check#ProductionClose`).

## Budgets (P15)

`mantle.other.BudgetServices` and `BudgetReportServices`, with `other/Budgets.js`; the records are Mantle's `Budget`,
`BudgetItem`, `BudgetRevision`, `BudgetRevisionImpact` and `BudgetParty`, with `BudgetControlPolicy`,
`BudgetCommitment` (`entity/other/BudgetAndTaxEntities.xml`). A budget's organization is its period's
party (`TimePeriod.partyId`); its other parties are `BudgetParty` rows (`store#BudgetParty`, `BUDGET_EDIT`).

- **States.** Draft, Approved, Closed and Cancelled (`StatusFlowTransition`). `create#Budget` makes a draft and records
  its creator; it and the item writers need `BUDGET_EDIT` in the budget's organization. `change#BudgetState` approves
  (`BUDGET_APPROVE`; an approval of the one approval model, kind `AakBudget`, decided by a holder on the organization's
  staff; not by any who wrote the draft, its creator and the editors of its amounts (`ApprovalContributor`), unless
  `allowAccountingSelfApproval`, when the decision is marked self-approved; each account's sub periods must add up to its
  total; while an organization's rule asks for more approvers the budget stays a draft), closes an approved budget or cancels a draft (`BUDGET_EDIT`,
  with a reason). The item writers (`store#BudgetItem`, `store#BudgetItemsSubPeriods`, `store#BudgetItemDetail`,
  `store#BudgetItemDetailsSubPeriods`) refuse a budget that is not a draft (`BUDGET_NOT_DRAFT`). The control and the
  BOSS lists read an approved budget as of its latest revision, never items written around `revise#Budget`.
- **Revisions.** Approval is revision `000`: a `BudgetRevision` and a `BudgetRevisionImpact` holding
  each item's amount. `revise#Budget` (`BUDGET_EDIT`) changes an approved budget's amounts (lines by item or by account
  and sub period, or the matrix form `glAccountId` with `amountMain` and `amountPer1`–`12`) as the next revision with its
  reason; `BudgetItem.amount` is audit-logged with the reason. `get#BudgetAmounts` and `run#BudgetVariance` read the
  amounts as of a revision (the latest impact of each item at or before it), or of the revision in effect at
  `asOfDate`. Each approval and revision stores its PDF (`template/other/Budget.print.html.fancy`) as immutable `RecordContent` with the revision number in `recordRevision`.
  A PDF that cannot be made is logged and the revision stands.
  A budget has one line of an account and sub period (`BUDGET_LINE_EXISTS`); several from data count as their sum, and a revision by
  account sets the whole amount on the first.
  Amounts move freely within the total last approved (the last `BudgetRevision` with an `approvalId`; of a budget approved by data, the
  last revision, or its amounts). A revision that raises
  that total, or the part of it on accounts other than income, waits as a `BudgetRevisionRequest` (kind `AakBudgetRevision`, by
  the organization's rules for `AakBudget`): a holder of `BUDGET_APPROVE` who wrote none of it approves or refuses it with
  `decide#BudgetRevision`, a budget editor withdraws it there, and the budget keeps its amounts until then. A further raise
  joins the revision that waits, which is asked again with everyone's reasons (`reasonsJson`). A revision that by itself stays within
  the total takes effect at once and ends the waiting one, whose askers get `BudgetRevisionEnded` and may ask again. One
  that takes back so much of the waiting raise that the rest is within the total takes effect with that rest and everyone's reasons
  (`joinedWaiting`), and the notice says so. Where `allowAccountingSelfApproval` is on, a user holding both permissions
  revises at once, marked self-approved. The approvers get the `BudgetRevisionApproval` notice.
- **Control.** `BudgetControlPolicy` rows are effective-dated with audit-logged key fields (`store#Policy`,
  `ACCOUNTING_ADMIN`, the `store#Rate` pattern): the organization, optionally a budget, an account and a stage (request,
  purchase order, expense), the action (Ignore, Warn, Stop) and a threshold percent. Spending of an account on a day
  counts against the approved budget's item for the sub period holding the day, else for its whole period. The decision
  compares the actual (posted debits less credits, without a period close's closing entries) and committed (open
  reserved commitments by `commitmentDate`) after the spending with the threshold: no policy or Ignore is not
  controlled, Warn reserves with a warning, Stop refuses (`BUDGET_EXCEEDED`) unless a user holding `BUDGET_OVERRIDE`
  gives an override reason. `check#Budget` previews it.
- **Commitments.** `reserve#Commitment` (request or order line), `convert#Commitment` (to the next stage; with
  `invoiceId`, a bill's posted debit lines) and `release#Commitment`, each idempotent per source line, revision and
  stage (a different amount or account under the same key is `SOURCE_REVISION_REUSED`; retries are checked again under
  the budget's lock). A new revision of a source line releases the earlier one's open commitment and holds its amount
  less what the earlier ones passed on. A converted commitment's open amount is its amount less what later stages hold
  (not blocked or reversed), and it is Converted when none is left, so committed and actual never count the same
  spending; a commitment converts only on its own account, and on another it gives up its share (a released child).
  Reserve and release need `INVOICE_APPROVE`, `BUDGET_EDIT` or `ACCOUNTING_ADMIN` in the organization, convert also
  `PAYABLE_EDIT`; release takes only a closed or cancelled source's commitments unless the user holds `BUDGET_OVERRIDE`
  or `ACCOUNTING_ADMIN`. A refused Stop is kept as a `BcBlocked` commitment, in its own transaction
  (`record#BlockedCommitment`, ordered by the budget item's lock; the commitment's relationships carry no foreign keys
  for this), and the `BudgetOverride` notification goes once to the organization's users holding `BUDGET_OVERRIDE`; the
  line's notice is marked read when it passes.
- **Bills.** `change#InvoiceState`'s approval of a bill (so `approve#Payable` too) calls `convert#Commitment` with the
  bill after its posting: each debit line of the posting in effect converts its purchase order line's open commitment
  (`OrderItemBilling`; each commitment's open amount used once across the bill's lines) and becomes an actual
  commitment, keyed by the bill's approved version (its draft's fingerprint, what its `AakPayable` approval is bound to);
  an account's lines are decided together, with the budgets
  locked in order, and `budgetOverrideReason` passes a Stop. When the approval is undone (Approved to Received) or the
  bill cancelled, the revert SECAs call `reverse#InvoiceActuals`: its actuals are Reversed and the order commitments
  open again. `get#InvoiceFinanceDetail`'s `budgetRows` are the invoice's commitments (F75).
- **Variance.** `run#BudgetVariance` (`ACCOUNTING_VIEW`) checks the organization and that the period is the budget's own
  or one of its sub periods (F6), and answers each account's budget as of the revision, committed, actual, remaining,
  variance and its percent (none for a zero budget). `run#BudgetExpenseReport` and `run#BudgetExpenseDetailReport` stay
  as they were for their callers.
- **Spec.** `AccountingBudgets`.

## Reports (P16)

The report runs in `mantle.ledger.LedgerReportServices`, `FinanceReportServices` and
`mantle.sales.SalesReportServices`, with `ledger/FinanceReports.js` and `sales/SalesAnalysis.js`. Each checks report read
(`ACCOUNTING_VIEW`) in the organization through `AccountingPolicy.organization`, so Mantle's REST report paths and every
caller are scoped (F6), and answers `asOf` with `complete` and the reasons a figure is incomplete.

- **Periods and figures.** `get#ReportBasicInfo`, which `run#IncomeStatement`, `run#BalanceSheet`,
  `run#CashFlowStatement`, `run#RetainedEarningsStatement` and `run#FinancialRatios` call, refuses a period that is not
  the organization's own or one of an organization it rolls up to (`PERIOD_UNAVAILABLE`), and answers each period's GL
  summary rows (`summaryRows`): a closed period's stored `GlAccountOrgTimePeriod` rows, an open period's summed from its
  posted entries by book day when the report runs (§4 of impl-accounting, F16), so no report depends on
  `realTimeGlSummary`. `get#GlAccountClassReportInfo` reads its class from those rows (and reads them itself, checked,
  when called without). The open-period sums are `FinanceReports.periodTotals`, which period close also stores as the
  closed period's rows. A closed period without stored rows, and postings in another currency than the base, are named in
  `incompleteReasons`. With `childOrgPeriods` the rolled-up organizations' periods are each read for their own
  organization.
- The postings before open periods are summed once per organization and carried forward by the postings between
  periods; `childOrgPeriods` reads only the organizations the user works in.
- **`get#PeriodSeriesSummary`** totals the same rows by period and class; `get#AccountLedgerInfo` opens from the period's
  summary row and reads its entries by book day; a reader without `PAYROLL_VIEW` gets payroll's as one "Payroll" line after
  the opening balance, so the account adds up. `run#GeneralLedger` does the same for each account and currency
  (`FinanceReports.js ledger`): the line comes before the account's other lines, whose running balances go on from it.
- **What is stored is everyone's.** A balance, total or count that is stored, or that decides a change, is made from every
  record, whatever its user is shown (payroll's, `PayrollOrigin.js`): the recalculations of an account's balances
  (`recalculate#GlAccountOrgSummaries`, `recalculate#GlAccountOrgTimePeriodAmounts`), the unposted transactions a period or
  a journal closes with, an invoice's and a payment's applied totals, the reversal of an application's postings, the refunds
  and payments already made for a payment or invoice, a bank line's candidates and a payment method's open payments. Such a
  read has authorization off, after the service's own check of the user. `disable-authz` on a `service-call` covers the
  finds of the service it calls and no further: a service which that one calls reads as the user again, and needs it of its
  own.
- **A payment the user is not shown stays applied.** An invoice settled by one (an expense bill paid with net pay) is
  cancelled or set back to unpaid by a holder of `PAYROLL_VIEW`; anyone else is told so before anything changes
  (`PAYMENT_UNAVAILABLE`: `unpay#Invoice`, which `cancel#Invoice` calls first).
- **`run#PostedAmountSummary`** answers each account's posted debits, credits, net and balance before and after, in one
  currency, by book day (`PostedAmountSummary` gained `accountingDate` and `isPosted` for its conditions); a fiscal period
  sets the days; without one the through date is included, as it always was.
- **`run#PartnerLedger`**: each customer's (or supplier's) movements on the receivable (or payable) accounts, by book day,
  with opening, running and closing balances and each line's invoice, payment or journal entry; over 5,000 lines it lists
  the first 5,000 and leaves the balances unavailable (`complete` false).
- **`run#OrganizationBalances`**: what the organization and each other one owe one another (P5, Between organizations).
- **`run#SalesAnalysis`**: the organization's sales orders placed, issued quantities, issued sales invoices (by book day)
  and returns, grouped by product, customer or customer class, each read capped at 2,000 documents and named when capped.
  Only sales lines (the ItemSales types) and returns once requested count; credit memos no return made are not counted;
  without a period or days, the fiscal month holding today. The search-backed `get#SalesOrderSummary`,
  `get#SalesInvoiceSummary`, `get#SalesTopProduct` and `get#InvoicesByCustomerClass` need report read and read the
  organizations named that the user may read, else every one the user works in. The first three also answer a holder of
  `COMMERCE_VIEW` without report read for `productStoreIds` all in their store scope (Commerce P11), as the stores'
  organizations with the costs withheld unless `PRODUCT_COST_VIEW`; `currencyUomIds` narrows them to currencies
  (`SalesReportStoreScope`).
- **Spec.** `AccountingStatements` (two spec-local organizations): an open month summed, a closed month read from its
  stored rows, the series, posted amounts, partner ledger and sales analysis, and the refusals of another organization,
  its periods and a user without report read.

## Returns and order changes (P17)

**Flags.** Two dated switches, off by default: `AccountingPolicy.returnSettlementRequired`, set through `store#Preferences`,
and `SalesPolicy.salesInvoiceFinalizedAtShip`, set with the Sales defaults (plans/archive/Data-Model-Review.md R42), since Mantle's
ReturnToResponse and OrderToCash flows assert the old behavior:
- `returnSettlementRequired` (D11): `ReturnApprovedProcess` only creates the return shipment, `ShipmentDeliveredReturnReceive`
  and `ReturnReceivedProcess` stand aside, and responses come only from `settle#Return`. `ReturnServices.get#ReturnSettlementMode`
  answers whose return it is (the vendor of a customer return, the customer of a supplier return) and the flag.
- `salesInvoiceFinalizedAtShip` (D3): `ShipmentOutgoingPackedCreateInvoices` leaves the sales invoice in process with no
  payment applied, and `ShipmentShippedFinalizeInvoices` (shipped, or delivered unshipped) calls
  `InvoiceServices.finalize#ShipmentInvoices`, which dates it the ship day (invoice date, book day, due date), finalizes
  it and applies the order part's payments, as the pack did. A return shipment received through Mantle's own services
  under `returnSettlementRequired` sets each item's received quantity from its receipts (`sync#ReturnShipmentReceipts`).

**Receipt.** `WarehouseTaskServices.receive#ReturnItems` (`STOCK_RECEIVE`, Warehouse's contract): per return item on a
customer return shipment, the accepted units as stock (`receive#Asset` on the item's source) and the rejected units as a
receipt with no stock; `ReturnItem.receivedQuantity` grows, `returnQuantity` never changes, no response is processed.
The item reaches ReturnReceived (ReturnManResp for a manual response) when all its authorized quantity arrived, the return
when every item is handled, the shipment ShipDelivered when every source is. It refuses more than authorized
(`RECEIPT_EXCEEDS_RETURN`) and an organization without `returnSettlementRequired` (`RETURN_SETTLEMENT_OFF`).

**Settlement.** `ReturnServices.preview#ReturnSettlement` and `settle#Return` (logic in `order/ReturnSettlement.js`):
- Eligibility: a customer item what was received (authorized, for a receiptless credit) less what its standing billing links
  settled, within what its order line billed less what every return credited; a supplier item what was shipped back
  (ReturnShipped or later) within what was billed less earlier supplier credits. An item's discount and tax children follow
  it, prorated by the quantity settled.
- A return's quantities are in the product's stock unit; its credits, and their billing links, are in the order line's unit
  at the line's price, counted from the line's start over all of its returns (Units, above), a cancelled credit left out:
  `cancel#Invoice` takes its lines off the items' `responseAmount`. What a later return may still take of an adjustment is what
  was billed of it less its price on each return that is not cancelled, settled or not (`calculate#OrderItemReturnable`); a
  line of its own that is no product, as freight, has the amount given for it as its price, and is credited, refunded and
  settled for that. With settlement it has nothing to receive, so it is a credit without receipt.
- What comes back with a line (`order/ReturnAdjustments.js`): the discounts, charges and tax under it, and its share of the
  discounts of the order itself, spread over the product lines of the part by what each was billed. A share is counted from
  the line's start, as its parts are billed: what goes with all that is back, rounded, less what the other returns took. So
  a share too small for a cent comes with a later piece, and all that comes back has all that was billed. The shares are
  return items under the line's; `proratedPrice` keeps a share as worked out, so another `returnPrice` is a person's: it is
  credited as given and the next return does not make up for it. One a person takes off the return is cancelled and does not
  come again. They are worked out again when the item's quantity changes, also as its remainder is closed
  (`update#ReturnItem`), and at an item's first credit by `settle#Return`, by what is billed and credited then, as an invoice
  or a supplier's bill may have come or gone since. After its first credit they stay: a credit made is never lowered.
- An item that is replaced gives nothing back, so it has no share and does not count as back, but for what was credited of it.
- A discount added after its goods were billed can be on a draft of its own, below nothing, that cannot be finalized. While
  it stands a settlement that would take it back is refused (`CREDIT_EXCEEDS_INVOICE`), with the draft's number and what to do,
  and a return that is raised has no share of it.
- At a price finer than the currency the credits of a line are counted from its start, as those of a converted line (Units,
  above): three at 10.005, billed 30.02, are credited 10.01, 10.01 and 10.00. Where several invoices billed the line, each rounded its
  own part, and the credits follow them one after the other, also where the return needs no settlement.
- A line billed on several invoices is credited over them in the order they billed it, each for no more than it billed of
  the line and at no more than its price; the memo has a line and a billing link for each. A credit that names no invoice
  (`respond#ReturnItems` without a settlement) counts with the first ones that have some left. A customer's credit memo is
  linked to its invoice (`creditForInvoiceId`) when it credits one; the cap on an invoice's credits
  (`CREDIT_EXCEEDS_INVOICE`, `InvoiceWorkflowLib.js` `creditedTotal`) counts its lines on a memo over several too.
- An invoice may have billed more of a discount than goes with its goods: the order's own is billed whole on its first
  invoice. Of 40.00 less 4.00 billed 6.00 and 30.00, one of four pieces is 9.00, more than the first invoice came to. What a
  credit would take over such an invoice is moved to another invoice of the order that has as much left (`fit`): an amount off
  the one and the same on the other, linked with a quantity of none. No more is moved than those discounts hold the invoice
  down, so a credit made by hand still counts against it. Each invoice's credits come to its total once all of it is back.
- The preview answers each item's quantities, the lines of the request with their amounts, the credit, refund and
  replacement totals, the original payment a refund goes to, its `previewVersion` and the first refusal it would meet
  (`reasonCode`). A reader (the side's view or edit permission, or `ACCOUNTING_VIEW`) previews.
- `settle#Return` checks the writer's permission first (`FORBIDDEN`: a customer return needs `RECEIVABLE_EDIT`, a refund
  also `PAYMENT_EDIT`, a receiptless credit also `RETURN_CREDIT_APPROVE`; a supplier return `PAYABLE_EDIT`), answers a
  retried operation key with the first result, recomputes the plan under lock (organization, return, items) and refuses
  another version (`RECEIPT_CHANGED`), more than eligible (`CREDIT_CAP_EXCEEDED`), a refund beyond the original's
  refundable amount (`CREDIT_CAP_EXCEEDED`) or while one is pending (`REFUND_PENDING`), and a closed period or lock
  (`CLOSED_PERIOD`).
- A customer return responds through the internal `respond#ReturnItems` with its `settlement` parameter (Mantle's
  `process#ReturnItemResponses` refuses a return under the flag, `RETURN_SETTLEMENT_REQUIRED`): the quantities given,
  each billing link with its receipt, original invoice line, receiptless flag, reason, approver, settler and operation key;
  the credit memo is the organization's receivable credit (F350), issued through `change#InvoiceState` (approved by the
  settler when invoice approval is required; a receiptless one approved by its settler, who needs `INVOICE_APPROVE` and
  `allowAccountingSelfApproval`); a credit is the
  customer credit account; a refund is spread over the order's captured payments, largest first, each a
  `create#RefundPayment` for the credit memo, delivered at once without a gateway. The settlement commits first
  (`record#ReturnSettlement`); then each gateway refund (`refund#SinglePayment`, keyed by the settlement's key and index)
  runs in its own transaction with its attempt recorded before the call (a `PaymentLifecycleEvent`), so a retry calls no
  gateway twice. A decline marks that refund declined, its amount refundable again, and leaves the credit and the other
  refunds (`REFUND_DECLINED`); a refund with no gateway answer is declined; a pending or unfinished call stays promised
  (`REFUND_PENDING`, read from the credit memos' refunds); a replacement is Mantle's replacement order for the quantity given, recorded on `replacedQuantity`.
- Adjustments are credited by their total times the share of the item credited so far, less what they credited before, each
  on the invoice of its part of the line as far as that billed some of it, and the rest on the others that did. That share
  and the invoice's are rounded apart and may differ by a cent or two, so the credit of the last of an invoice's line takes
  the last of the adjustment the invoice has, and the credits of the line come to what the invoice billed (not of an
  adjustment that a person gave an amount for: that is credited as given);
  a credit's unit is at most the billed unit price; a line asked twice is refused (`DUPLICATE_LINE`).
- A supplier return makes one credit per item and bill, its adjustments netted in and each linked by its own return item
  (what a discount would take below nothing on a bill of other goods is moved to the bill with the most), through
  `create#InvoiceCreditMemo` linked to the bill (a payable draft),
  (what a bill billed at no price is a line of no amount on the credit of another bill, and refused where there is none),
  links the billing to the bill line and the PO receipt, and queues the bill's match re-evaluation.
- An item settled for all it authorizes is completed with its children (`complete#ReturnItem`); a receiptless one first
  has its remainder closed (ReturnReceived).

**Between pack and ship.** `InvoiceServices.release#ShipmentDraftInvoice` (`RECEIVABLE_EDIT`): before the shipment ships,
the invoice lines billed for it and their billing links are removed, its sources and issuances no longer name the invoice,
and an invoice left with no line is cancelled, so packing again bills it again; a shipped shipment (`SHIPMENT_SHIPPED`) or
an invoice no longer in process (`INVOICE_FINALIZED`) is refused. `PaymentServices.refund#OrderPayment` (`PAYMENT_EDIT`)
refunds a captured order payment through `create#RefundPayment`, with the gateway's `refund#SinglePayment` when the
payment has one, within what is unapplied and not refunded (`get#PaymentRefundSummary`). Both take an operation key.

## Portals (P18)

Accounting's customer and supplier pages are the PASS Billing and Supplier apps (mr-pass); what they reach is here.

- **External access (CX-PORTALS).** `mantle.party.ExternalAccessCapability` is one record of an organization for its
  outside party: `recordType` (Invoice or Order) and `recordId`, the revision issued, `scopes` (InvoicePay; BillUpload
  and OrderAcknowledgement), expiry, revocation and the digest of a bearer token shown once.
  `mantle.party.ExternalAccessServices` (logic in `party/ExternalAccess.js`): `create#AccessCapability` (an issued
  customer invoice with `RECEIVABLE_EDIT`, a purchase order with `PAYABLE_EDIT`, in the record's organization; answers
  the record's page on the organization's site), `revoke#`, `find#AccessCapabilities`, `check#AccessToken` (misses limited
  per requester) and `check#AccessCapability` (a token's record within its scope, or a record whose outside party the
  signed-in user holds a contact grant for, on that organization's app; anything else NotFound). `invite#Contact` makes a
  PASS invitation bound to an app and an outside organization; `redeem#Invitation` then gives the account's party an
  `ExternalAccessContact` grant for that organization, app and party, with no user group. `find#Contacts` lists a party's
  grants in effect and `end#Contact` ends one with the links its contact made, both with the invitation's permission; the end
  of the person's contact relationship to the party ends it too, and so does the end of their membership of the site that
  serves the app, but not a suspension of it (`ExternalAccess.eecas.xml`). Every token lookup counts
  against the requester's limit (the framework's `requesterKey`) before it is made. A new pay link revokes the earlier
  ones its issuer kind made (`issuerKind`: the organization's, or a contact's).
- **Site apps.** `public/PublicApps.js` lists the apps a site may mount; Billing and Supplier take an internal
  organization as target (`PublicSiteApp.targetId`), which only an operator sets and a core mount save keeps, and add
  readiness checks (`check#AppReadiness`). `pageUrl` builds a page's address from the canonical host and the mount.
- **Portal services.** `mantle.account.PortalServices` (logic in `account/Portal.js`), each taking PASS's `input` map,
  finding the organization the site's app serves and checking the capability or contact first:
  `issue#InvoiceAccess` (a pay link: `send#Invoice` mails it when the organization has a Billing site; a contact can
  make one to share), `find#Invoices`, `get#Invoice` (number, dates, lines, total, paid and due only),
  `start#InvoicePayment`, `get#PaymentResult`, `submit#SupplierBill` and `get#Submission`. Each is an operation in
  `forum/ForumSchema.js` and `script/PassRoutes.js`, served by `PassApi`, which takes the two token writes from a
  registered deployment without a session and a file for any operation with one.
- **Invoice payment.** The organization's gateway is `AccountingPolicy.invoicePayGatewayConfigId` (one of its
  PaymentGatewayOrganization bindings; `store#Preferences`). `start#InvoicePayment` locks the invoice, answers a retried
  operation, resumes an attempt still pending, else creates a promised card payment for what is due
  (`forInvoiceId`) with its `PortalPaymentAttempt` (in its own transaction), then calls `authorize#SinglePayment` with
  `returnUrl`, the app's return path carrying the attempt and a reference only it holds. The pages show, refresh and
  capture only portal attempts; the invoice page and the `resolve_PortalPayments` job (unsettled attempts only) ask the
  gateway; an attempt the gateway has nothing of after five minutes is cancelled. One it may have (authorized, held for review,
  its answer lost, its page open) ends only by the gateway's answer, however old: until then the invoice takes no other
  payment from the page. An authorization the gateway says expired, held or approved, ends: its payment is promised again
  without its references (`apply#PaymentGatewayDetails`), and an attempt's is cancelled. The job looks
  at each later each time (`PaymentAttempts.js` `due`, `checked`), and it alone sends a capture again that the gateway answered
  with an error, under a new key; a capture whose answer was lost keeps its key. A declined capture's approval is released at
  once; until it is, the attempt is pending and the invoice takes no other. An authorization is captured only while the
  invoice owes all of it; else it is released, the attempt's outcome is `notNeeded`, and the page says that the card was not
  charged. Accounting settles one the gateway cannot tell about on the payment's Gateway tab: Record the
  outcome (also of an authorization whose gateway has no lookup or release and does not capture it), or Release. The return reference reads its attempt while pending and for a day after it settles, while the invoice is issued. A hosted gateway answers
  pending with its page (`PaymentGatewayResponse.redirectUrl`); `get#PaymentResult` asks the gateway
  (`get#SinglePaymentGatewayDetails`) and captures an authorization, and `PaymentApplyForInvoice` applies a delivered
  payment. Nothing the payer's browser brings back is read. Test gateway: `hostedPending#PaymentAuthorization`,
  `alwaysPending#` and `alwaysDecline#PaymentDetails`.
- **Typed attempts** (AC-02, X9; mr-pass impl-shop P5). `PortalPaymentAttempt.purposeEnumId` names whose attempt it is:
  `PapInvoice` (Billing's, also when empty), `PapShopCheckout` (Shop's checkout, `ShopCheckout.js`), `PapShopRenewal` and
  `PapEventRegistration` (later). Each worker selects its own purpose: Billing's pages and `resolve_PortalPayments` read only
  invoice attempts, Shop's `reconcile_StoreCheckouts` only its own. `PaymentAttempts.js` is the coordinator the other
  purposes use (create, the due attempts with backoff, the payment's state, a lookup in its own transaction under the
  posting guard). `authorize#OrderPayments` skips a promised payment whose attempt is unsettled, so a placement never
  authorizes a payment its provider is still deciding. It sends none that would take the order's live payments over its
  total: the log says so, and the order's page asks for a lower amount. For an order back from a hold (`afterHold`) it sends
  only a payment whose authorization the gateway never approved or refused by its present method and for its present amount;
  one expired since or declined is authorized again by a person. A part's one payment not sent yet, else its one declined, follows the part's total (`update#OrderPartTotal`):
  it is for what the part's other live payments leave.
- **Supplier bills.** `submit#SupplierBill` answers a repeat of the operation or of the supplier's bill number with the
  first `SupplierBillSubmission`, stages the file under `pass@media-root/bills`, checks its leading bytes are the PDF,
  PNG or JPEG it says (kept with that extension) and scans it (`pass@scanner-service`, or the server's malware scan),
  and makes the incoming draft through `import#Bill`'s core (`Payables.js` `portalBill`, the capability in place of
  `PAYABLE_IMPORT`), the file becoming its content only when clean. It never approves.
- **Posting guard.** While Portal.js completes one checked portal payment it names it in the execution context's shared
  map (`PostingGuard.PORTAL_PAYMENT`); that payment's posting, or its application's, to the organization it is paid to
  skips the user's organization check. Nothing else does (F378).

## Setup and activation (P19)

An organization's accounting is activated once, from a setup run (AC-01). `mantle.ledger.SetupServices` checks
`ACCOUNTING_ADMIN` and the organization (`AccountingPolicy.organization(p, "admin")`); the involved logic is in
`ledger/AccountingActivation.js`.

- **Chart templates.** A template is an organization with the `OrgAccountingTemplate` role and an accounting preference,
  holding its account assignments, type defaults and mappings; Mantle's installed chart ships one, DefaultSettings.
  `init#PartyAccountingConfiguration` copies it (`sourcePartyId`), now also its variance reason and tax authority
  accounts. A person's own call of it (Marble's Accounting Preferences, REST) needs finance administration of the
  organization, from a template or another organization they administer. The installed chart has a migration clearing account, 913000000, the `GatMigrationClearing` default.
- **Run.** `mantle.ledger.config.AccountingSetupRun` is the organization's one run (unique by organization): the template,
  the opening day, the migration clearing account, `runVersion`, the activation's transaction, user and date, and the
  last open item import (`lastImportJson`). `AccountingSetupBalance` holds its opening trial balance lines (an account's
  debit or credit, in the base currency).
- **`store#SetupRun`.** An organization with no preference, its own or inherited through its rollup, is set up from the
  template
  (`init#PartyAccountingConfiguration` with the base currency, fiscal year start and costing basis, and the posting guard
  on); for one with its own, a changed basis goes through `store#Preferences`; one that
  inherits keeps its parent's basis (`BASIS_INHERITED`). It makes the
  fiscal periods of the opening day (`get#OrganizationFiscalTimePeriods`), and replaces the lines (`balances`, or
  `balancesCsvText` with account, debit and credit) or saves one (`balanceLine`; empty amounts remove it). Every save
  raises `runVersion` and needs the version reviewed; an activated run, and a new opening day or migration account once
  open items are imported, are refused.
- **Open items.** `import#OpenItems` takes rows, a CSV text or a file (direction, partyId, documentNumber, documentDate,
  dueDate, openAmount; currencyUomId and description optional) and runs `create#OpenItem` for each in its own
  transaction: a real invoice (`InvoiceSales`; the organization the from or to party by side) with `openingSetupRunId`
  (the opening flag), dated at its document date, due at its own due date (no term, so its due schedule is one portion
  then), booked on the opening day (`accountingDate`), with one `ItemOpeningBalance` line on the migration account
  (`overrideGlAccountId`); it is finalized or approved through `update#Invoice`, so `InvoiceGlPost` posts it (with the
  guard, on the opening day) and `InvoiceIssuedDueSchedule` writes its schedule, and a posting that does not complete
  refuses the row. A refused row is named with its reason code and the rest are kept; the same organization, side, party
  and number answers the invoice made before (or `OPEN_ITEM_CONFLICT` for another amount or due day); `verifyOnly`
  checks only, without a lock, and keeps its results apart (`lastCheckJson`). The posting guard must be on
  (`POSTING_GUARD_REQUIRED`); a cancelled invoice is not a repeat. An open bill is imported approved, stamped with the
  importer's approval, so it needs `INVOICE_APPROVE` (the status flow's transition); an internal counterparty and a
  document after the opening day are refused; one in another currency posts at the rate of the opening day, and with no
  rate its posting is refused (`RATE_MISSING`). No tax, approval workflow, budget or email runs for an opening item. The
  rows run in their own transactions, so a caller that changed the run in its own open transaction must commit first. A
  credit memo allocated over an open item's lines takes the account mapped to `ItemOpeningBalance` for the side, never
  migration clearing (`CREDIT_ACCOUNT_MISSING` without one).
- **`preview#OpeningBalances`** answers the run, the templates, the lines with their totals, the tie-out of each
  receivable and payable control account (the AR and AP defaults and what the opening items posted to) against what the
  open items posted there, a page of the open items with each side's count and total, and the last import.
- **`check#Readiness`** answers a row per check, each `ok`, `warning` or `blocker` with its message and items, one check
  that fails named and the others going on: preferences, chart, the open periods of the opening day, the posting guard,
  the migration account, the AR and AP accounts, mappings, read over the rollup chain, naming a summary account (impl-accounting F71, F251) and
  mapped accounts not in the chart (F190, F250, F271), the inventory WIP and transfer accounts and costing basis, the
  exchange rates (`EXCHANGE_RATES`: a currency of open documents or pending payments with no rate to the base currency on
  the opening day blocks; unmapped exchange gain and loss accounts warn), the sales tax gateway, a bank
  account, the paused `send_SalesInvoicePastDueEmails` job, the production cost accounts (a warning), entries already posted (which the opening balances add to),
  balanced lines and the open items' tie-out.
  `get#Readiness` also answers `setupStatus` (unconfigured, inSetup, active or configured) for Home.
- **`activate#Accounting`** locks the organization and the run, answers a retried operation key, answers an activated run
  with its transaction (posting nothing again), refuses a stale `runVersion` and any readiness blocker, then posts one
  `AttOpeningBalance` transaction on the opening day through `post#AcctgTrans` (`reviewed`): each line on its account,
  a control account's line on the migration account, which then nets to zero; the run becomes `AsrActivated`.

## Base-currency posting (P20)

Every posting is in its organization's base currency, `PartyAcctgPreference.baseCurrencyUomId` (AC-19, CX-FX); the
single-currency refusal of P4 and P19 (D18) is gone. The logic is in `ledger/Currencies.js`.

- **Rates.** `Currencies.rateOn(from, to, day)` is the rate in effect at the end of a calendar day in the user's zone:
  the pair's own dated `UomConversion`, else the inverse of the opposite pair's (divided to 12 places, half up). Every
  rate is a `number-rate` (`NUMERIC(28,12)`): the factor, a provider's proposal and a document's rate are decimals of 12
  places end to end, `store#Rate` rounding what it is given half up. A document keeps the rate it posted at with its
  date, source and target currency
  (`Invoice`/`Payment.exchangeRate`, `exchangeRateDate`, `exchangeRateSource`, `exchangeRateToUomId`; `documentRate`):
  the one already on it, else the rate of its book day, written once, so its adjustments and applications use it and a
  later rate change affects later documents only.
- **`post#AcctgTrans`.** Before the posting guard, an unposted transaction whose `amountUomId` is not the base currency
  is converted (`convert`, locking the organization, then the transaction): at the rate it carries
  (`AcctgTrans.exchangeRate`, which `post#Invoice`, `post#InvoiceAdjustment` and `post#Payment` pass from their
  document), else the rate of its book day. Each line's `originalCurrencyAmount` keeps the document amount and `amount`
  becomes the base amount rounded to the base currency, each side trued up on its largest line to the side's total at
  the rate (so a control line holds exactly its document's total at the rate); `amountUomId` becomes the base currency,
  `originalCurrencyUomId` the document's, and the rate, its date and source are kept on the transaction. A base-currency
  transaction reads one row more and is otherwise posted as before. With no rate the transaction stays as it is: with
  the guard on it is refused (`RATE_MISSING`; an automatic posting goes to the error journal), with the guard off
  Mantle's own check holds it in the error journal. `verifyOnly` converts nothing and reports a missing rate.
- **Whose rate.** A document's own posting re-posted from the error journal takes its document's rate and keeps it on
  the document (F423); a kept rate is taken again on a re-post when nothing depends on it (its own posting, adjustments
  and applications reversed) and it was not taken for the book day, or when the base currency changed (F421); a rate
  must be a positive decimal (F422). A posting of an asset's cost (receipt, issuance, variance, issuance delta) converts
  at the asset's rate (`Asset.exchangeRate`, kept by its first posting at its acquisition day), so its inventory account
  clears; one in another currency than the asset's cost, or holding several assets, is refused (`ASSET_CURRENCY`, F417).
  A revaluation changes such a cost at the asset's kept rate (`ASSET_RATE_MISSING` without one). `verifyOnly` checks an
  application posting as `convertApplication` converts it, writing nothing.
  An application posting re-posted from the error journal is converted as an application (F418). An invoice
  adjustment posts its control line cumulatively: the invoice's total after it at the rate, less what its postings put
  there (F419).
- **Payments.** A payment in another currency posts unapplied, never straight to the receivable or payable, and each
  application posts on its own.
- **Realized exchange.** `post#PaymentApplication` converts an application in another currency line by line
  (`convertApplication`): the base record's line (the payment, else the invoice) at its rate and the other document's at
  its rate. Each line is what brings the document's cleared total, over its posted unreversed application postings, to
  the cleared amount at its rate, so a document applied in full clears exactly what it posted, whatever each
  application rounds to. The difference is booked to `GatForExGain` (a credit) or `GatForExLoss` (a debit), mapped by
  DefaultSettings to 817000000 and 797000000 (with their assignments, which `init#PartyAccountingConfiguration`
  copies). No rate or no exchange account: `RATE_MISSING`/`MAPPING_MISSING` with the guard on, else the error journal.
- **Reports.** Summaries and statements hold the base currency; postings made before P20 in another currency stay named
  incomplete, as P16 built. The invoice reconciliation compares an invoice in another currency at its kept rate and
  the aging total converted the same way; a payment in another currency is left out of the payment check, which is named
  incomplete. The close's missing-rate row (`PccMissingRates`) uses the kept or day rate.
- **Provider rates (AC-16).** `refresh#Rates` calls the service an `ExchangeRateProvider` enumeration names
  (`AccountingPolicy.rateProviderServiceName`, set through `store#Preferences`, which accepts only those
  enumerations' services; none by default). The shipped provider, `get#EcbRates`, reads the European Central Bank's
  daily euro reference rates (free, no key) or a copy of its file passed as `sourceText` (for a server without outbound
  access, and the specs); providers implement `define#RateProvider`. Each currency of the organization's invoices and
  payments, or of `uomIdList`, gets a `CurrencyRateProposal` to the base currency, a cross rate through the provider's
  currency (12 places), not active until `accept#RateProposals` stores it through `store#Rate`;
  `reject#RateProposals` rejects. Each decision runs in its own transaction under the organization's lock; a pair and
  day already proposed or accepted answers that proposal. A rate of a pasted file is marked (`isPasted`), its source names
  the user who pasted it ("Pasted by ..."), and the provider's own rate replaces it while it is proposed; an accepted one stays, and the fetch's message and the log name the two rates. All need `ACCOUNTING_ADMIN`. `refresh#Rates` runs outside a
  transaction: the provider is asked first and `propose#Rates` writes the proposals in their own (F425). Rates are
  global, so `store#Rate`, the CSV import and accepting a proposal check `Currencies.ratesAdmin`: finance administration
  of every internal organization (ACCOUNTING_ADMIN, which AccountingPolicy scopes to all of them) or a system
  administrator (F420).
- **Kept as they are.** The settlement workbench (`CURRENCY_MISMATCH`), the payment lifecycle drafts, payment runs and
  internal transfers stay in the base currency; a document in another currency is paid through Mantle's payment and
  `apply#*` services. Credit exposure stays in the policy's currency (P10's `CURRENCY_DIFFERENT`), and landed costs
  refuse a bill in another currency (P13).

## Libraries

- `ledger/EntityLib.js`: the helpers the finance modules share: entity reads without artifact authorization (each
  module checks its permissions first), calls and probes, dates and book days (`bookDay`: the calendar day, else the
  timestamp's day in the user's zone), display values, amounts, refusals with reason codes (`denied`, `reasonCode`),
  party names that leave out private parties, paging and operation keys. Nothing in it authorizes.
- `ledger/AccountingPolicy.js`: permissions, organization scope and record checks; a refusal has a reason code.
- `ledger/Currencies.js`: rates by day, document rates, the base-currency conversion of a posting and of an
  application, the rate CSV import and provider proposals.
- `ledger/PostingGuard.js`: the posting choke point. It decides an automatic posting from the transaction's source
  fields, and asks `ACCOUNTING_GL_POST` of a manual or reversal posting unless its caller passes `reviewed`.
- `account/InvoiceWorkflowLib.js`: an invoice's scope for a read or a write, and the hold guard. `Payables.js`,
  `InvoiceMatch.js`, `InvoiceWorkflow.js`, `PaymentTerms.js`, `PaymentRuns.js`,
  `InvoiceAttachments.js`, `PaymentWorkflow.js`, `PaymentLifecycle.js`, `PaymentSettlement.js`, `PaymentOutput.js`,
  `Credit.js`, `Collections.js`, `RecurringInvoices.js`, `ledger/Aging.js`, `BankReconciliation.js` and
  `order/ReturnSettlement.js` hold the logic too involved for XML Actions; the other services are inline XML Actions.

## The posting guard flag

`AccountingPolicy.postingGuardEnabled`, off by default, gates the posting guard and the invoice and payment
`MAPPING_MISSING` refusal. Mantle's OrderToCash, ProcureToPay, ReturnToResponse, InvoicePaymentMisc and Payroll
flow specs need them off: they post with the demo account assignments, and some of their postings go to the error
journal. The other P4–P5 controls hold whatever it says. BOSS's demo organization turns it on.

## Tests

The Accounting specs make their own data, users and spec-local permission groups, and no spec depends on BOSS. The
gateway specs use the test gateway in `service/mantle/account/PaymentTestServices.xml`: `alwaysPending#` for
authorization, capture and refund, `alwaysDecline#PaymentRelease`, `alwaysDecline#PaymentRefund` and
`alwaysApprove#PaymentDetails` for a lookup that approves, named in the spec's own `PaymentGatewayConfig`. The gateway
`ledger#` (`PaymentTestGateway.js`) keeps transactions of its own, which no rollback touches, so a spec can compare what it holds
and took with the books (`test/account/GatewayLedgerFixtures.js`).

```sh
./moq test mr-mantle
./moq test mr-mantle --spec AccountingReceivables,AccountingDelivery,AccountingCustomerFinance
./moq test mr-mantle --spec AccountingSettlement,AccountingSettlementConcurrency,AccountingApplicationRules
./moq test mr-mantle --spec AccountingPaymentLifecycle,AccountingPaymentCorrections,AccountingPaymentOutput,AccountingPaymentNotifications
./moq test mr-mantle --spec AccountingPaymentGateway,AccountingPaymentRefunds,AccountingInternalTransfers
./moq test mr-mantle --spec AccountingPayables,AccountingMatching
./moq test mr-mantle --spec AccountingPaymentRuns,AccountingPaymentRunControls,AccountingPaymentRunFiles,BankOutputFiles
./moq test mr-mantle --spec AccountingBankReconciliation,BankFileServices
./moq test mr-mantle --spec AccountingPeriodClose,AccountingProjectCost
./moq test mr-mantle --spec AccountingTax,TaxStatementServices
./moq test mr-mantle --spec AccountingCredit,AccountingCollections,AccountingRecurringAging
./moq test mr-mantle --spec AccountingValuation,ProductStandardCosts
./moq test mr-mantle --spec AccountingBudgets,BudgetServices
./moq test mr-mantle --spec AccountingCurrency,AccountingReports
./moq test mr-mantle --spec AccountingReturns,ReturnToResponseBasicFlow,OrderToCashBasicFlow
./moq test mr-mantle --spec AccountingPortals --spec AccountingPortalPayments
./moq test mr-mantle --spec AccountingSetup
```

The PDF specs need a Chromium for PDF (`screen-facade/pdf@chromium-path`; see [Run-Deploy](../../../../../docs/Run-Deploy.md) and
[Client-Testing](../../../../docs/dev/Client-Testing.md)); without one every PDF spec fails. The results are in
mr-boss's `plan/impl-accounting.md`.
