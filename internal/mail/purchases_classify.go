package mail

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
)

const (
	// PurchasesScoreThreshold is the 60-point threshold for both Track A
	// (Purchase/Billing) and Track B (Shipping/Delivery).
	PurchasesScoreThreshold = 60

	// PurchaseKind values stored in mail_messages.purchase_kind.
	PurchaseKindNone     = "none"
	PurchaseKindReceipt  = "receipt"
	PurchaseKindShipping = "shipping"

	maxPurchaseTextScanBytes = 64 << 10 // 64 KiB cap for text-body regex/phrase scans
)

// PurchaseClassificationInput carries all local message metadata, text,
// attachment inventory / BODYSTRUCTURE, and extracted raw-HTML schema.org
// signals for deterministic two-track Purchases scoring.
type PurchaseClassificationInput struct {
	FromAddress       string
	Subject           string
	TextBody          string
	ListID            string
	ListUnsubscribe   string
	Attachments       []MailAttachmentMeta
	AttachmentsJSON   string
	BodyStructureJSON string
	Schema            PurchaseSchemaSignals
}

// PurchaseClassificationResult holds the persisted pre-learning base scores and
// base kind computed by ClassifyPurchase.
type PurchaseClassificationResult struct {
	PurchaseBaseScore int
	ShippingBaseScore int
	PurchaseKind      string
}

var (
	// Track A dedicated billing/order sender local-parts (lowercased, +subaddress stripped).
	purchaseSenderLocalParts = map[string]struct{}{
		"receipts":     {},
		"receipt":      {},
		"billing":      {},
		"invoices":     {},
		"invoice":      {},
		"orders":       {},
		"order":        {},
		"payments":     {},
		"payment":      {},
		"auto-confirm": {},
		"order-update": {},
		"accounting":   {},
		"purchases":    {},
		"purchase":     {},
		"checkout":     {},
	}

	// Track A known payment processor domains (exact or subdomain match).
	paymentProcessorDomains = []string{
		"stripe.com",
		"paypal.com",
		"squareup.com",
		"paddle.com",
		"lemonsqueezy.com",
		"gumroad.com",
		"fastspring.com",
		"braintreegateway.com",
	}

	// Track B shipping sender local-parts.
	shippingSenderLocalParts = map[string]struct{}{
		"shipment-tracking": {},
		"shipping":          {},
		"delivery":          {},
		"tracking":          {},
		"shipment":          {},
		"ship-confirm":      {},
		"dispatch":          {},
	}

	// Track B major shipping carrier domains (exact or subdomain match).
	shippingCarrierDomains = []string{
		"ups.com",
		"fedex.com",
		"usps.com",
		"dhl.com",
		"dhl.de",
		"dpd.com",
		"dpd.co.uk",
		"dpd.de",
		"royalmail.com",
		"ontrac.com",
		"lasership.com",
		"hermesworld.com",
		"evri.com",
		"gls-group.eu",
		"postnl.nl",
		"chronopost.fr",
		"colissimo.fr",
		"canadapost.ca",
		"auspost.com.au",
		"purolator.com",
	}

	// Shared multi-merchant payment processor domains whose exact-sender feedback
	// learning is capped to bias_level in [-1, +1] (+/-15 score cap).
	cappedPaymentProcessorDomains = []string{
		"paypal.com",
		"stripe.com",
		"squareup.com",
		"venmo.com",
		"shopify.com",
	}

	// Explicit shared multi-merchant payment addresses capped to [-1, +1] / +/-15.
	cappedSharedPaymentAddresses = map[string]struct{}{
		"service@paypal.com":             {},
		"member@paypal.com":              {},
		"receipts@stripe.com":            {},
		"noreply@stripe.com":             {},
		"noreply@messaging.squareup.com": {},
		"mailer@shopify.com":             {},
		"venmo@venmo.com":                {},
		"no-reply@venmo.com":             {},
		"noreply@venmo.com":              {},
	}

	// Track A strong subject phrases (+40).
	strongPurchaseSubjectPhrases = []string{
		"your receipt",
		"receipt for",
		"receipt from",
		"payment receipt",
		"purchase receipt",
		"order receipt",
		"invoice #",
		"invoice no",
		"invoice number",
		"tax invoice",
		"your invoice",
		"invoice from",
		"order confirmation",
		"order confirmed",
		"order #",
		"your order with",
		"your order from",
		"thanks for your order",
		"thank you for your order",
		"thanks for your purchase",
		"thank you for your purchase",
		"payment received",
		"payment confirmation",
		"payment confirmed",
		"payment processed",
		"subscription renewed",
		"renewal confirmation",
		"auto-renewal",
		"credit memo",
		"billing statement",
		"you sent a payment",
		"you paid",
	}

	// Track A strong standalone words (English + unambiguous European receipt/invoice terms, +40).
	strongPurchaseSubjectWords = map[string]struct{}{
		"receipt":  {},
		"receipts": {},
		"invoice":  {},
		"invoices": {},
		"refund":   {},
		"refunded": {},
		"rechnung": {},
		"quittung": {},
		"facture":  {},
		"reçu":     {},
		"recu":     {},
		"factura":  {},
		"recibo":   {},
		"fattura":  {},
		"ricevuta": {},
		"factuur":  {},
		"faktura":  {},
		"kvitto":   {},
	}

	// Track A moderate subject words (+20).
	moderatePurchaseSubjectWords = map[string]struct{}{
		"order":        {},
		"billing":      {},
		"statement":    {},
		"purchase":     {},
		"payment":      {},
		"subscription": {},
		"renewal":      {},
		"charged":      {},
	}

	// Receipt/invoice PDF filename terms (+45).
	receiptPDFFilenameTerms = []string{
		"receipt",
		"invoice",
		"order",
		"statement",
		"billing",
		"payment",
		"rechnung",
		"quittung",
		"facture",
		"reçu",
		"recu",
		"factura",
		"recibo",
		"fattura",
		"ricevuta",
		"factuur",
		"faktura",
		"kvitto",
	}

	// Track B shipping/delivery subject phrases (+40).
	shippingSubjectPhrases = []string{
		"has shipped",
		"have shipped",
		"order shipped",
		"item shipped",
		"out for delivery",
		"arriving today",
		"arriving tomorrow",
		"arriving soon",
		"package delivered",
		"has been delivered",
		"was delivered",
		"your delivery",
		"delivery update",
		"delivery confirmation",
		"tracking number",
		"shipment confirmation",
		"shipment update",
		"shipment notification",
		"in transit",
		"on its way",
		"package is on the way",
		"shipped:",
		"versandbestätigung",
		"versandbestatigung",
		"zustellung",
		"zugestellt",
		"expédiée",
		"expediee",
		"expédié",
		"expedie",
		"livraison",
		"livrée",
		"livree",
		"enviado",
		"entregado",
		"spedizione",
		"consegna",
		"verzonden",
		"bezorgd",
	}

	// Track B body tracking cues (+25).
	bodyTrackingCues = []string{
		"track your package",
		"track your order",
		"track package",
		"track shipment",
		"track your shipment",
		"track delivery",
		"tracking #",
		"tracking number",
		"tracking id",
		"tracking code",
		"sendungsverfolgung",
		"suivre votre colis",
		"seguir envío",
		"seguir envio",
	}

	// Abandoned-cart phrases penalized (-45) in both subject and body.
	abandonedCartNegativePhrases = []string{
		"left in your cart",
		"items in your cart",
		"in your cart",
		"forgot something",
		"still thinking about",
		"complete your purchase",
		"finish your order",
	}

	// Promotional / marketing phrases penalized (-45) in subject always, and in
	// body when no strong receipt/invoice signal (schema.org, PDF, or strong subject)
	// is present so store-receipt footer upsells ("10% off your next order") do not
	// suppress genuine receipts.
	promoNegativePhrases = []string{
		"% off",
		"off your next",
		"off your order",
		"flash sale",
		"promo code",
		"discount code",
		"coupon",
		"price drop",
		"back in stock",
		"deal of the day",
		"daily deal",
		"shop now",
		"limited time",
		"limited-time",
		"free shipping on",
		"save up to",
		"exclusive offer",
		"special offer",
		"clearance sale",
		"black friday",
		"cyber monday",
	}

	// Currency amount regexes supporting international symbols/ISO codes and
	// both US/UK (1,234.56 / 1234.56) and European (1.234,56 / 1 234,56) formats.
	currencyAmountRe = regexp.MustCompile(
		`(?i)(?:` +
			`(?:US\$|CA\$|AU\$|NZ\$|HK\$|S\$|R\$|C\$|A\$|[$€£¥₹₩₽₪₫₱฿])\s*(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?` +
			`|` +
			`\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|PLN|CZK|INR|NZD|SGD|HKD|MXN|BRL|ZAR|KRW)\s+(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?` +
			`|` +
			`\b(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:€|£|¥|₹|zł|Kč|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|PLN|CZK|INR|NZD|SGD|HKD|MXN|BRL|ZAR|KRW|kr)\b)` +
			`)`,
	)

	// Labeled total/charge line: total label near a currency amount (within 40 chars on same line).
	labeledTotalRe = regexp.MustCompile(
		`(?i)\b(?:grand\s+total|order\s+total|total\s+paid|total\s+charged|total\s+due|total\s+ttc|amount\s+paid|amount\s+due|amount\s+charged|balance\s+due|payment\s+amount|you\s+paid|total|charged|gesamtbetrag|gesamt|endbetrag|summe|montant|importe|totale|totaal|beløb|belopp|summa)\b[^\n\r]{0,40}(?:` +
			`(?:US\$|CA\$|AU\$|NZ\$|HK\$|S\$|R\$|C\$|A\$|[$€£¥₹₩₽₪₫₱฿])\s*(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?` +
			`|` +
			`\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|PLN|CZK|INR|NZD|SGD|HKD|MXN|BRL|ZAR|KRW)\s+(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?` +
			`|` +
			`\b(?:\d{1,3}(?:[.,\s]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:€|£|¥|₹|zł|Kč|\b(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|SEK|NOK|DKK|PLN|CZK|INR|NZD|SGD|HKD|MXN|BRL|ZAR|KRW|kr)\b)` +
			`)`,
	)
)

// ClassifyPurchase runs the deterministic two-track 60-point Purchases
// classifier and returns pre-learning Track A (purchase_base_score), Track B
// (shipping_base_score), and purchase_kind ('none' | 'receipt' | 'shipping').
func ClassifyPurchase(in PurchaseClassificationInput) PurchaseClassificationResult {
	subjectLower := strings.ToLower(strings.TrimSpace(in.Subject))
	bodyScan := in.TextBody
	if len(bodyScan) > maxPurchaseTextScanBytes {
		bodyScan = bodyScan[:maxPurchaseTextScanBytes]
	}
	bodyLower := strings.ToLower(bodyScan)

	// Inspect PDF attachments across Attachments, AttachmentsJSON, and BodyStructureJSON.
	hasReceiptPDF, hasGenericPDF := inspectPurchasePDFAttachments(in.Attachments, in.AttachmentsJSON, in.BodyStructureJSON)

	// Track A — Purchase / Billing positives.
	trackA := 0
	switch {
	case in.Schema.HasOrderOrInvoiceWithPrice:
		trackA += 80
	case in.Schema.HasOrderOrInvoiceNoPrice:
		trackA += 65
	case in.Schema.HasPaidReservation:
		trackA += 65
	}

	subjectPurchaseScore := scorePurchaseSubject(subjectLower)
	trackA += subjectPurchaseScore

	if isPurchaseOrProcessorSender(in.FromAddress) {
		trackA += 25
	}

	// Currency totals in text body (or subject fallback when body is unfetched).
	currencyText := bodyScan
	if strings.TrimSpace(currencyText) == "" {
		currencyText = in.Subject
	}
	if currencyText != "" {
		if labeledTotalRe.MatchString(currencyText) {
			trackA += 30
		} else if currencyAmountRe.MatchString(currencyText) {
			trackA += 10
		}
	}

	if hasReceiptPDF {
		trackA += 45
	} else if hasGenericPDF {
		trackA += 10
	}

	// Track B — Shipping / Delivery positives.
	trackB := 0
	if in.Schema.HasParcelDelivery {
		trackB += 70
	}
	if matchesAnyPhrase(subjectLower, shippingSubjectPhrases) {
		trackB += 40
	}
	if isShippingOrCarrierSender(in.FromAddress) {
		trackB += 30
	}
	if matchesAnyPhrase(bodyLower, bodyTrackingCues) {
		trackB += 25
	}

	// Shared negative / promo guardrails (applied to both tracks).
	negatives := 0
	if in.Schema.HasGmailPromoAnnotation {
		negatives -= 60
	}
	hasStrongReceiptAnchor := in.Schema.HasOrderOrInvoice() || hasReceiptPDF || subjectPurchaseScore >= 40
	hasPromoOrCart := matchesAnyPhrase(subjectLower, abandonedCartNegativePhrases) ||
		matchesAnyPhrase(bodyLower, abandonedCartNegativePhrases) ||
		matchesAnyPhrase(subjectLower, promoNegativePhrases) ||
		(!hasStrongReceiptAnchor && matchesAnyPhrase(bodyLower, promoNegativePhrases))
	if hasPromoOrCart {
		negatives -= 45
	}
	hasListHeader := strings.TrimSpace(in.ListUnsubscribe) != "" || strings.TrimSpace(in.ListID) != ""
	if hasListHeader && !in.Schema.HasOrderOrInvoice() && !hasReceiptPDF {
		negatives -= 35
	}

	purchaseScore := trackA + negatives
	shippingScore := trackB + negatives

	kind := PurchaseKindNone
	switch {
	case purchaseScore >= PurchasesScoreThreshold:
		kind = PurchaseKindReceipt
	case shippingScore >= PurchasesScoreThreshold:
		kind = PurchaseKindShipping
	}

	return PurchaseClassificationResult{
		PurchaseBaseScore: purchaseScore,
		ShippingBaseScore: shippingScore,
		PurchaseKind:      kind,
	}
}

func scorePurchaseSubject(subjectLower string) int {
	if subjectLower == "" {
		return 0
	}
	if matchesAnyPhrase(subjectLower, strongPurchaseSubjectPhrases) {
		return 40
	}
	words := tokenizeSubjectWords(subjectLower)
	for _, w := range words {
		if _, ok := strongPurchaseSubjectWords[w]; ok {
			return 40
		}
	}
	for _, w := range words {
		if _, ok := moderatePurchaseSubjectWords[w]; ok {
			return 20
		}
	}
	return 0
}

func tokenizeSubjectWords(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
}

func matchesAnyPhrase(haystack string, phrases []string) bool {
	if haystack == "" {
		return false
	}
	for _, p := range phrases {
		if containsPhraseWordBoundary(haystack, p) {
			return true
		}
	}
	return false
}

func containsPhraseWordBoundary(haystack, phrase string) bool {
	if phrase == "" || len(phrase) > len(haystack) {
		return false
	}
	firstRune := rune(0)
	for _, r := range phrase {
		firstRune = r
		break
	}
	lastRune := rune(0)
	for _, r := range phrase {
		lastRune = r
	}
	checkStart := unicode.IsLetter(firstRune) || unicode.IsDigit(firstRune)
	checkEnd := unicode.IsLetter(lastRune) || unicode.IsDigit(lastRune)

	offset := 0
	for offset <= len(haystack)-len(phrase) {
		idx := strings.Index(haystack[offset:], phrase)
		if idx < 0 {
			return false
		}
		start := offset + idx
		end := start + len(phrase)
		startOK := true
		if checkStart && start > 0 {
			prev := lastRuneOf(haystack[:start])
			if unicode.IsLetter(prev) || unicode.IsDigit(prev) {
				startOK = false
			}
		}
		endOK := true
		if checkEnd && end < len(haystack) {
			next := firstRuneOf(haystack[end:])
			if unicode.IsLetter(next) || unicode.IsDigit(next) {
				endOK = false
			}
		}
		if startOK && endOK {
			return true
		}
		offset = start + 1
	}
	return false
}

func firstRuneOf(s string) rune {
	for _, r := range s {
		return r
	}
	return 0
}

func lastRuneOf(s string) rune {
	var last rune
	for _, r := range s {
		last = r
	}
	return last
}

func splitSenderLocalAndDomain(fromAddr string) (local, domain string) {
	addr := normalizePurchaseFeedbackSender(fromAddr)
	at := strings.LastIndexByte(addr, '@')
	if at <= 0 || at == len(addr)-1 {
		return "", ""
	}
	local = addr[:at]
	if plus := strings.IndexByte(local, '+'); plus > 0 {
		local = local[:plus]
	}
	domain = addr[at+1:]
	return local, domain
}

func domainMatchesAny(domain string, patterns []string) bool {
	if domain == "" {
		return false
	}
	for _, pat := range patterns {
		if domain == pat || strings.HasSuffix(domain, "."+pat) {
			return true
		}
	}
	return false
}

func isPurchaseOrProcessorSender(fromAddr string) bool {
	local, domain := splitSenderLocalAndDomain(fromAddr)
	if local == "" {
		return false
	}
	if _, ok := purchaseSenderLocalParts[local]; ok {
		return true
	}
	return domainMatchesAny(domain, paymentProcessorDomains)
}

func isShippingOrCarrierSender(fromAddr string) bool {
	local, domain := splitSenderLocalAndDomain(fromAddr)
	if local == "" {
		return false
	}
	if _, ok := shippingSenderLocalParts[local]; ok {
		return true
	}
	return domainMatchesAny(domain, shippingCarrierDomains)
}

func inspectPurchasePDFAttachments(atts []MailAttachmentMeta, attachmentsJSON, bodyStructureJSON string) (hasReceiptPDF, hasGenericPDF bool) {
	checkPart := func(contentType, filename string) {
		ct := strings.ToLower(strings.TrimSpace(contentType))
		fn := strings.ToLower(strings.TrimSpace(filename))
		isPDF := ct == "application/pdf" || ct == "application/x-pdf" || strings.HasSuffix(fn, ".pdf")
		if !isPDF {
			return
		}
		if fn != "" && matchesAnyPhrase(fn, receiptPDFFilenameTerms) {
			hasReceiptPDF = true
			return
		}
		hasGenericPDF = true
	}

	for _, a := range atts {
		checkPart(a.ContentType, a.Filename)
	}
	if !hasReceiptPDF && strings.TrimSpace(attachmentsJSON) != "" && attachmentsJSON != "[]" {
		var decoded []MailAttachmentMeta
		if json.Unmarshal([]byte(attachmentsJSON), &decoded) == nil {
			for _, a := range decoded {
				checkPart(a.ContentType, a.Filename)
			}
		}
	}
	if !hasReceiptPDF && strings.TrimSpace(bodyStructureJSON) != "" && bodyStructureJSON != "{}" {
		var root bodyStructureNode
		if json.Unmarshal([]byte(bodyStructureJSON), &root) == nil && root.Type != "" {
			var walk func(n bodyStructureNode)
			walk = func(n bodyStructureNode) {
				if hasReceiptPDF {
					return
				}
				if strings.EqualFold(n.Type, "multipart") {
					for _, ch := range n.Children {
						walk(ch)
					}
					return
				}
				ct := strings.ToLower(n.Type + "/" + n.Subtype)
				fn := n.Filename
				if fn == "" && n.Params != nil {
					for k, v := range n.Params {
						if strings.EqualFold(k, "name") || strings.EqualFold(k, "filename") {
							fn = v
							break
						}
					}
				}
				checkPart(ct, fn)
			}
			walk(root)
		}
	}
	return hasReceiptPDF, hasGenericPDF
}

// normalizePurchaseFeedbackSender normalizes an exact sender email address for
// mail_purchase_sender_feedback (exact address — never strips +subaddress or
// generalizes to domain).
func normalizePurchaseFeedbackSender(fromAddr string) string {
	return strings.ToLower(strings.TrimSpace(fromAddr))
}

// isCappedPurchaseFeedbackSender reports whether senderAddr belongs to a known
// shared multi-merchant payment processor (PayPal, Stripe, Square, Venmo,
// Shopify) or a consumer webmail domain, capping feedback learning to
// bias_level in [-1, +1] (+/-15 score delta).
func isCappedPurchaseFeedbackSender(senderAddr string) bool {
	norm := normalizePurchaseFeedbackSender(senderAddr)
	if norm == "" {
		return false
	}
	if _, ok := cappedSharedPaymentAddresses[norm]; ok {
		return true
	}
	at := strings.LastIndexByte(norm, '@')
	if at <= 0 || at == len(norm)-1 {
		return false
	}
	domain := norm[at+1:]
	if _, ok := consumerWebmailDomains[domain]; ok {
		return true
	}
	return domainMatchesAny(domain, cappedPaymentProcessorDomains)
}

// PurchaseFeedbackScoreDelta converts a sender's persisted bias_level (-2..+2)
// into a classifier score adjustment, enforcing the +/-15 cap on shared payment
// processors and consumer webmail domains.
func PurchaseFeedbackScoreDelta(senderAddr string, biasLevel int) int {
	if biasLevel == 0 {
		return 0
	}
	if isCappedPurchaseFeedbackSender(senderAddr) {
		if biasLevel > 0 {
			return 15
		}
		return -15
	}
	switch {
	case biasLevel >= 2:
		return 65
	case biasLevel == 1:
		return 25
	case biasLevel == -1:
		return -30
	default: // <= -2
		return -85
	}
}

// ClampPurchaseFeedbackBias clamps a requested bias_level to the legal range
// for senderAddr ([-1, +1] for capped shared payment processors / consumer
// webmail; [-2, +2] otherwise).
func ClampPurchaseFeedbackBias(senderAddr string, biasLevel int) int {
	limit := 2
	if isCappedPurchaseFeedbackSender(senderAddr) {
		limit = 1
	}
	if biasLevel > limit {
		return limit
	}
	if biasLevel < -limit {
		return -limit
	}
	return biasLevel
}

// NextPurchaseFeedbackBias computes the next bias_level for senderAddr after
// one manual Purchases override action (manual_add or manual_remove):
//   - Opposite-direction correction (bias > 0 + manual_remove, or bias < 0 +
//     manual_add) immediately resets to 0 (neutral).
//   - Same-direction or neutral moves 1 step toward +2 / -2 (or +1 / -1 for
//     capped shared payment processors and consumer webmail).
func NextPurchaseFeedbackBias(senderAddr string, currentBias int, action string) int {
	switch action {
	case MailViewOverrideAdd:
		if currentBias < 0 {
			return 0
		}
		return ClampPurchaseFeedbackBias(senderAddr, currentBias+1)
	case MailViewOverrideRemove:
		if currentBias > 0 {
			return 0
		}
		return ClampPurchaseFeedbackBias(senderAddr, currentBias-1)
	default:
		return ClampPurchaseFeedbackBias(senderAddr, currentBias)
	}
}

// EvaluatePurchaseDecision combines stored pre-learning base scores with the
// exact sender's learned bias_level and the User's mail_purchases_include_shipping
// preference to determine:
//   - autoMatchedPurchases: whether the message auto-matches Purchases
//   - shippingRoutedToNotifications: whether a shipping message fell through to
//     Notifications because mail_purchases_include_shipping is false.
func EvaluatePurchaseDecision(
	fromAddress string,
	purchaseBaseScore, shippingBaseScore int,
	biasLevel int,
	includeShipping bool,
) (autoMatchedPurchases, shippingRoutedToNotifications bool) {
	delta := PurchaseFeedbackScoreDelta(fromAddress, biasLevel)
	effectivePurchase := purchaseBaseScore + delta
	effectiveShipping := shippingBaseScore + delta

	matchesTrackA := effectivePurchase >= PurchasesScoreThreshold
	matchesTrackB := effectiveShipping >= PurchasesScoreThreshold

	if matchesTrackA || (includeShipping && matchesTrackB) {
		return true, false
	}
	if !includeShipping && matchesTrackB {
		return false, true
	}
	return false, false
}
