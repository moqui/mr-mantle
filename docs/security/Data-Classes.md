# Data classes of the business model

The personal and financial data of Mantle's entities, which mr-boss and mr-pass share, in the classes of the
framework's [Data-Classes](https://github.com/moqui/mr-moqui/blob/master/docs/security/Data-Classes.md): what a class
gets by default is there, and what these fields get besides is here.

## Secret

Encrypted by the server in the row and in the audit log. No screen or service of BOSS or PASS answers one whole, but
where the table says.

| Field | What it is | Answered to |
| --- | --- | --- |
| `CreditCard.cardNumber`, `BankAccount.accountNumber` | Card and bank account numbers | Nobody in an ordinary read, which has them masked; whole to the owner's own user and `PAYMENT_NUMBER_VIEW`, one at a time after a recent sign-in (`PaymentMethodServices.get#PaymentMethodNumber`). A pay run's bank file and a check have the account number |
| `CreditCard.cardSecurityCode` | The card's security code | Nobody. Cleared after the authorization it was given for, and by the hourly job `clear_StaleCardSecurityCodes` when none came within an hour |
| `FinancialAccount.finAccountCode`, `FinancialAccount.finAccountPin` | The code and PIN that spend an account's balance, a gift card's among them | The PIN, nobody. The code, masked on Marble ERP's screens and prints (the account's record, a column its account list offers, and the prints of a statement, a payment and a check's stub; `ledger/EntityLib.js` `accountCodeText`); whole, one at a time after a recent sign-in (`FinancialAccountServices.get#FinancialAccountNumber`), to `PAYMENT_NUMBER_VIEW` and the own user of the owner the account was made for, not one it was given to later (`ownerChangedDate`). A message or a payment's gateway response names the account by its id |
| `PaymentGatewayAccessToken.accessToken` | A payment provider's access token; its login is in the framework's `SystemMessageRemote` | Nobody |
| `EventRegistrationOffer.entryCodeKey`, `CalendarShare.publishToken` | What entry codes and publish links are made from | The link, to who shares the calendar |

Kept only as a digest: a kiosk badge and its PINs (`KioskBadge.tokenHash`, `KioskBadge.pinHash`, `KioskBadge.oneTimePinHash`),
a shared calendar's password (`CalendarShare.passwordHash`), a registration's credential
(`EventRegistration.credentialHash`), and the tokens of links and invitations (their `tokenHash` fields).

## Restricted

| Field | What it is | At rest | Read by |
| --- | --- | --- | --- |
| `PartyIdentification.idValue` | Government, tax and other identification numbers | Encrypted, with a blind index | The last four characters where shown, of a number under eight characters none; a tax identification never; under the organization filters the tax and government types are found only by the accounting, payroll, tax form and HR permissions and the party itself |
| `PartyQualification.referenceNumber` | The number of a licence, certificate or identity document | Encrypted, and kept from AI | People, within its scope; an identity document's or work permit's masked, to the person and HR, and whole to them one at a time after a recent sign-in (`DevelopmentServices.get#QualificationNumber`) |
| `PayrollTaxProfile.profileValues` | A worker's tax declarations | Encrypted | `PAYROLL_VIEW` of the employer |
| `Person.mothersMaidenName` | A security answer elsewhere | Encrypted | Nobody |
| `TaxAuthorityParty.partyTaxId` | The number a party is registered under with a tax authority | Encrypted, and kept from AI | The last four characters where shown, of a number under eight characters none; whole to `TAX_STATEMENT_EDIT`, one at a time (`TaxServices.get#TaxRegistrationNumber`), and to `ACCOUNTING_ADMIN` for the organization's own |
| `Employee.taxAccountNumbers` | An employee's numbers with tax authorities | Encrypted, and kept from AI | - |
| `FormResponseAnswer.restrictedText`, in the form a `TaxStatement` names | The taxpayer numbers of both parties on a W-2 or a 1099 | Encrypted, and kept from AI | As the statement; the numbers of a 1099 by their last four digits on its page, whole in its export |
| `BankAccount.routingNumber` | The bank of an account | Not encrypted: it is public, and names no account | As the payment method |
| `EmploymentOffer.payAmount`, `EmploymentChangePay.salaryAmount`, an `EmploymentLetter` that holds pay terms (`includesPay`), and the rows of `EmploymentSalary`, `EmploymentPayBasis`, `EmploymentPayHistory`, `EmployeeAdvance` and `EmploymentBenefit` | What a person is or was offered and paid | Not encrypted | `PAYROLL_VIEW` of the employer; a person who is offered a post, their own letter |
| The rows of `PayrollInput`, `PayrollRunEmployment`, `PayrollRunResult`, `Payslip`, `PayslipItem`, `PayrollExchangeRow`, `PayrollObligation`, `PayrollRecovery` and `TaxStatement` | A pay run: each amount with how it came about, what was paid and withheld | Not encrypted | The same; a worker their own issued payslips |
| The other answers of that form (`FormResponseAnswer.valueText`) | The amounts, names and addresses that were filed | Not encrypted | As the statement |
| The rows of `EmploymentPayDetail` and `PayrollAdjustment` | Deductions with their payee and reference: garnishments, support, union dues | Not encrypted | The same |
| The rows of `EmploymentLeave` and `LeaveRequest` | Leave and its reason, which can tell of health | Not encrypted | By the caller's People scope |
| The rows of `PeopleCase`, `PerformanceReview`, `PerformanceNote` and `UnemploymentClaim` | Confidential cases, reviews and claims about a worker | Not encrypted | A case, who holds `PEOPLE_CASE_HANDLE` for the employer; a review, the people in it and `PEOPLE_DEVELOP_VIEW`; a note, its author |
| `Person.birthDate`, `Person.gender`, `Person.maritalStatusEnumId`, `Person.residenceStatusEnumId` | About a person | Not encrypted | As the person's record |
| `PostalAddress.accessCode` | A door or gate code | Encrypted, and kept from AI | Who ships to the address, with the shipment; every other read of the address leaves it out. Who may change the address sets, replaces or removes it unseen, told only that there is one, and another street, unit, city, postal code, state or country removes it |
| `PostalAddress.directions` | The way to a home | Not encrypted | As the address |
| The rows of `PartyGeoPoint` | Where a person lives or is | Not encrypted | As the person's record |
| `CommunicationEvent.subject`, `CommunicationEvent.body`, `CommunicationEvent.note`; `Request.description`; `ForumHeldMail.body`; forum posts that not everyone may read, with their `ForumPostRevision` rows | The content of messages: mail, notes, cases, private conversations | Not encrypted | The people it was sent to or shared with, by the service that owns it |

## Confidential

Everything else that is about a person or a deal: parties with their addresses, orders, invoices, payments, credit
limits (`CustomerCreditPolicy.creditLimit`), the ledger, prices and costs. Read by artifact authorization, the organization filter and each service's own
check; nothing of it is encrypted by the server.

## How long it is kept

These jobs remove personal data:

| Job | Removes | After |
| --- | --- | --- |
| `clear_StaleCardSecurityCodes` | A card's security code | An hour, with no authorization |
| `prune_KioskAttempts` | A kiosk's refused attempts | 90 days |
| `purge_SalesLeadIntakes` | Name, organization, email and phone of an inquiry nobody verified | 30 days, or the organization's `SalesPolicy.intakeRetentionDays` |
| `purge_MarketingAudienceImports` | The file of an audience import | 30 days |
| `run_MarketingRetention` | The rows of those imports, public subscription requests not confirmed, expired links; tracking events | With the import; 7 days past the end of the request; `MarketingPolicy.statisticsRetentionDays`, and never where that is empty |
| `expire_StoreCheckouts`, `run_ShopOperations` | Nothing: they close checkouts and carts left behind | Their own end date |
| `pass_cleanup_staged_media`, `pass_cleanup_cursors` | Forum uploads on no post; expired cursors, opt-out tokens and export files; drafts nobody changed | Their own end date; a draft, `mantle@forum-draft-days` (90) |
| `pass_expire_held_mail` | Forum mail from a sender with no account | 30 days |
| `expire_ReportEvidence_hourly` (mr-pass) | The evidence of an anonymous problem report | 7 days |
| `pass_dispatch_operations` | A forum's operational data | By its `ForumRetentionPolicy`, when a site starts retention |

### Applicants and former employees

Two jobs of their own, paused and at 0 days (off) as shipped, since how long is the deployer's to decide. The days are the
job's parameter in Admin's jobs, and the audit log has each change of them. A run answers how many it removed, how many it
kept and why.

| Job | Its days count from | Goes | Stays |
| --- | --- | --- | --- |
| `purge_Applicants` `applicantDays` | The day an application was refused or withdrawn | The application, its interviews and scorecards, offers, letters, files and notes; the applicant with their addresses, when they have no login, relationship or other role and nothing names them | The mail an application came by, in its mailbox; a call that was held, by the days of calls |
| `purge_PersonnelRecords` `personnelDays` | The end of the person's last employment | Reviews and goals, training, qualifications with identity documents, skills, resume, checklists, letters, files and notes, emergency contacts, the applications of that time, and the reasons written on changes of the employment | The person and their login, the employment and its changes, custom fields, time, leave, pay, tax, expense claims, confidential cases |

Kept whole, and counted with why:

- who is held: HR or a recruiter keeps a person's records past their days, such as for a claim, with "Keep records" on the
  person's or the applicant's page (`RecordRetentionServices.hold#PersonnelRecords`), until they end it;
- an applicant who was hired, whose records go with the employment's, and a former employee who works here again;
- who has something open: an offer, an interview to come, an expense claim, an advance, a leave request, a change, an
  approval, a review, training, a checklist, a confidential case, a payslip;
- what has a file retained as evidence, or time worked on it, and an application with no date of its end (an imported one).

Other records about people, such as contacts and customers, stay until someone deletes them.

The spec `SecurityDocuments` fails when a component's entity has an encrypted field, or this page a field, that the
other does not.
