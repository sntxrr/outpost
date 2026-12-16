package mail

import (
	"fmt"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"
)

func TestExtractPurchaseSchemaSignals(t *testing.T) {
	t.Parallel()

	t.Run("JSON-LD single Order with price", func(t *testing.T) {
		t.Parallel()
		rawHTML := `<html><head><script type="application/ld+json">
		{"@context":"http://schema.org","@type":"Order","orderNumber":"123-456","price":"49.99","priceCurrency":"USD"}
		</script></head><body>Thanks!</body></html>`
		got := ExtractPurchaseSchemaSignals(rawHTML)
		if !got.HasOrderOrInvoiceWithPrice {
			t.Fatalf("HasOrderOrInvoiceWithPrice = false, want true (%+v)", got)
		}
		if got.HasGmailPromoAnnotation || got.HasParcelDelivery {
			t.Fatalf("unexpected flags set: %+v", got)
		}
	})

	t.Run("JSON-LD Order cancellation without price", func(t *testing.T) {
		t.Parallel()
		rawHTML := `<script type="application/ld+json">
		{"@context":"https://schema.org","@type":"Order","orderNumber":"987","orderStatus":"http://schema.org/OrderCancelled"}
		</script>`
		got := ExtractPurchaseSchemaSignals(rawHTML)
		if got.HasOrderOrInvoiceWithPrice || !got.HasOrderOrInvoiceNoPrice {
			t.Fatalf("got %+v, want HasOrderOrInvoiceNoPrice=true only", got)
		}
	})

	t.Run("JSON-LD top-level array and @graph", func(t *testing.T) {
		t.Parallel()
		arrayHTML := `<script type="application/ld+json; charset=utf-8">
		[{"@type":"Organization","name":"Acme"},{"@type":"Invoice","totalPaymentDue":{"@type":"PriceSpecification","price":129.50,"priceCurrency":"EUR"}}]
		</script>`
		gotArr := ExtractPurchaseSchemaSignals(arrayHTML)
		if !gotArr.HasOrderOrInvoiceWithPrice {
			t.Fatalf("array Invoice: got %+v, want HasOrderOrInvoiceWithPrice=true", gotArr)
		}

		graphHTML := `<script type="application/ld+json">
		{"@context":"https://schema.org","@graph":[{"@type":"WebSite","name":"Shop"},{"@type":"Order","acceptedOffer":[{"@type":"Offer","price":"15.00","priceCurrency":"GBP"}]}]}
		</script>`
		gotGraph := ExtractPurchaseSchemaSignals(graphHTML)
		if !gotGraph.HasOrderOrInvoiceWithPrice {
			t.Fatalf("@graph Order: got %+v, want HasOrderOrInvoiceWithPrice=true", gotGraph)
		}
	})

	t.Run("Paid reservation vs free RSVP and bare EmailMessage", func(t *testing.T) {
		t.Parallel()
		paidFlight := `<script type="application/ld+json">{"@type":"FlightReservation","reservationNumber":"ABC123","totalPrice":"342.00","priceCurrency":"USD"}</script>`
		if !ExtractPurchaseSchemaSignals(paidFlight).HasPaidReservation {
			t.Fatal("paid FlightReservation should set HasPaidReservation")
		}

		freeEvent := `<script type="application/ld+json">{"@type":"EventReservation","reservationNumber":"FREE1"}</script>`
		if got := ExtractPurchaseSchemaSignals(freeEvent); got.HasPaidReservation || got.HasOrderOrInvoice() {
			t.Fatalf("free EventReservation should not score: %+v", got)
		}

		zeroEvent := `<script type="application/ld+json">{"@type":"EventReservation","totalPrice":"0.00","priceCurrency":"USD"}</script>`
		if got := ExtractPurchaseSchemaSignals(zeroEvent); got.HasPaidReservation {
			t.Fatalf("$0.00 EventReservation should not score as paid: %+v", got)
		}

		bareEmail := `<script type="application/ld+json">{"@type":"EmailMessage","description":"Newsletter"}</script>`
		if got := ExtractPurchaseSchemaSignals(bareEmail); got != (PurchaseSchemaSignals{}) {
			t.Fatalf("bare EmailMessage should yield zero signals, got %+v", got)
		}
	})

	t.Run("ParcelDelivery with nested partOfOrder without price scores Track B only", func(t *testing.T) {
		t.Parallel()
		rawHTML := `<script type="application/ld+json">
		{"@type":"ParcelDelivery","trackingNumber":"1Z999","partOfOrder":{"@type":"Order","orderNumber":"555-123"}}
		</script>`
		got := ExtractPurchaseSchemaSignals(rawHTML)
		if !got.HasParcelDelivery {
			t.Fatalf("HasParcelDelivery = false, want true (%+v)", got)
		}
		if got.HasOrderOrInvoice() {
			t.Fatalf("nested partOfOrder without price must not score Track A: %+v", got)
		}
	})

	t.Run("Microdata Order, ParcelDelivery.partOfOrder, and Gmail PromotionCard", func(t *testing.T) {
		t.Parallel()
		microOrder := `<div itemscope itemtype="http://schema.org/Order">
			<div itemprop="merchant" itemscope itemtype="http://schema.org/Organization"><meta itemprop="name" content="Shop"/></div>
			<meta itemprop="orderNumber" content="ORD-42"/>
			<meta itemprop="priceCurrency" content="EUR"/>
			<span itemprop="price">59.00</span>
		</div>`
		gotOrder := ExtractPurchaseSchemaSignals(microOrder)
		if !gotOrder.HasOrderOrInvoiceWithPrice {
			t.Fatalf("Microdata Order: got %+v, want HasOrderOrInvoiceWithPrice=true", gotOrder)
		}

		microParcel := `<div itemscope itemtype="https://schema.org/ParcelDelivery">
			<div itemprop="partOfOrder" itemscope itemtype="https://schema.org/Order">
				<meta itemprop="orderNumber" content="ORD-99"/>
			</div>
		</div>`
		gotParcel := ExtractPurchaseSchemaSignals(microParcel)
		if !gotParcel.HasParcelDelivery || gotParcel.HasOrderOrInvoice() {
			t.Fatalf("Microdata ParcelDelivery.partOfOrder: got %+v, want HasParcelDelivery only", gotParcel)
		}

		microPromo := `<div itemscope itemtype="http://schema.org/PromotionCard"><meta itemprop="price" content="9.99"/><meta itemprop="priceCurrency" content="USD"/></div>`
		gotPromo := ExtractPurchaseSchemaSignals(microPromo)
		if !gotPromo.HasGmailPromoAnnotation {
			t.Fatalf("Microdata PromotionCard: got %+v, want HasGmailPromoAnnotation=true", gotPromo)
		}
	})

	t.Run("Gmail DiscountOffer and DealBadge JSON-LD", func(t *testing.T) {
		t.Parallel()
		for _, typ := range []string{"PromotionCard", "DiscountOffer", "DealBadge"} {
			rawHTML := fmt.Sprintf(`<script type="application/ld+json">{"@type":"%s","discountCode":"SAVE20"}</script>`, typ)
			got := ExtractPurchaseSchemaSignals(rawHTML)
			if !got.HasGmailPromoAnnotation {
				t.Fatalf("%s: HasGmailPromoAnnotation = false, want true", typ)
			}
		}
	})

	t.Run("Malformed JSON-LD single cleanup pass", func(t *testing.T) {
		t.Parallel()
		malformed := "<script type=\"application/ld+json\">\xEF\xBB\xBF<!--\n{\n  \"@type\": \"Order\",\n  \"description\": \"Line 1\nLine 2\",\n  \"price\": \"19.99\",\n}\n--></script>"
		got := ExtractPurchaseSchemaSignals(malformed)
		if !got.HasOrderOrInvoiceWithPrice {
			t.Fatalf("malformed JSON-LD cleanup failed: %+v", got)
		}

		unrecoverable := `<script type="application/ld+json">{@type: totally broken json</script>`
		if got2 := ExtractPurchaseSchemaSignals(unrecoverable); got2 != (PurchaseSchemaSignals{}) {
			t.Fatalf("unrecoverable JSON-LD should return empty signals, got %+v", got2)
		}
	})

	t.Run("Resource caps: 512 KiB HTML, 8x64 KiB JSON-LD, depth 32", func(t *testing.T) {
		t.Parallel()
		// 1) Order placed past 512 KiB HTML boundary must be ignored.
		hugeHTML := strings.Repeat("a", maxPurchaseSchemaHTMLBytes+128) +
			`<script type="application/ld+json">{"@type":"Order","price":"99.00"}</script>`
		if got := ExtractPurchaseSchemaSignals(hugeHTML); got.HasOrderOrInvoice() {
			t.Fatalf("Order past 512 KiB HTML cap should be ignored, got %+v", got)
		}

		// 2) 9th JSON-LD block must be ignored (cap is 8).
		var nineBlocks strings.Builder
		for i := 0; i < 8; i++ {
			nineBlocks.WriteString(`<script type="application/ld+json">{"@type":"Organization","name":"Filler"}</script>`)
		}
		nineBlocks.WriteString(`<script type="application/ld+json">{"@type":"Order","price":"20.00"}</script>`)
		if got := ExtractPurchaseSchemaSignals(nineBlocks.String()); got.HasOrderOrInvoice() {
			t.Fatalf("9th JSON-LD block should be ignored, got %+v", got)
		}

		// 3) Single JSON-LD block > 64 KiB must be ignored.
		oversizedBlock := `<script type="application/ld+json">{"@type":"Order","price":"10.00","pad":"` +
			strings.Repeat("x", maxPurchaseSchemaJSONLDBytes+100) + `"}</script>`
		if got := ExtractPurchaseSchemaSignals(oversizedBlock); got.HasOrderOrInvoice() {
			t.Fatalf(">64 KiB JSON-LD block should be ignored, got %+v", got)
		}

		// 4) JSON-LD nested deeper than depth 32 must be ignored.
		var deepJSON strings.Builder
		for i := 0; i < maxPurchaseSchemaDepth+4; i++ {
			deepJSON.WriteString(`{"wrap":`)
		}
		deepJSON.WriteString(`{"@type":"Order","price":"50.00"}`)
		for i := 0; i < maxPurchaseSchemaDepth+4; i++ {
			deepJSON.WriteString(`}`)
		}
		deepHTML := `<script type="application/ld+json">` + deepJSON.String() + `</script>`
		if got := ExtractPurchaseSchemaSignals(deepHTML); got.HasOrderOrInvoice() {
			t.Fatalf("JSON-LD deeper than 32 should be ignored, got %+v", got)
		}

		// 5) Microdata nested deeper than depth 32 must be ignored.
		var deepMicro strings.Builder
		for i := 0; i < maxPurchaseSchemaDepth+2; i++ {
			deepMicro.WriteString(`<div itemscope itemtype="http://schema.org/Organization">`)
		}
		deepMicro.WriteString(`<div itemscope itemtype="http://schema.org/Order"><meta itemprop="price" content="50.00"/></div>`)
		for i := 0; i < maxPurchaseSchemaDepth+2; i++ {
			deepMicro.WriteString(`</div>`)
		}
		if got := ExtractPurchaseSchemaSignals(deepMicro.String()); got.HasOrderOrInvoice() {
			t.Fatalf("Microdata deeper than 32 should be ignored, got %+v", got)
		}

		// 6) Non-numeric price ("Free") is NOT a paid reservation, and <script>/<style>
		//    text inside an itemprop element must not leak into captured microdata values.
		freeRes := `<script type="application/ld+json">{"@type":"EventReservation","price":"Free","priceCurrency":"USD"}</script>`
		if got := ExtractPurchaseSchemaSignals(freeRes); got.HasPaidReservation {
			t.Fatalf("price=Free should not count as paid reservation, got %+v", got)
		}
		scriptInMicro := `<div itemscope itemtype="http://schema.org/EventReservation"><span itemprop="price"><script>var x = 99.00;</script><style>.p{width:50px}</style>0.00</span></div>`
		if got := ExtractPurchaseSchemaSignals(scriptInMicro); got.HasPaidReservation {
			t.Fatalf("script/style text inside microdata itemprop should not leak into price, got %+v", got)
		}
	})
}

func TestClassifyPurchaseTwoTrack(t *testing.T) {
	t.Parallel()

	t.Run("Track A receipt via subject + billing sender + EU currency total", func(t *testing.T) {
		t.Parallel()
		res := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress: "billing@studio.de",
			Subject:     "Ihre Rechnung #2026-42",
			TextBody:    "Vielen Dank. Gesamt: 1.234,56 €",
		})
		// Subject Rechnung (+40) + billing@ (+25) + labeled total (+30) = 95
		if res.PurchaseBaseScore != 95 || res.PurchaseKind != PurchaseKindReceipt {
			t.Fatalf("got %+v, want PurchaseBaseScore=95 kind=receipt", res)
		}
	})

	t.Run("Track A French Facture with Montant EUR total", func(t *testing.T) {
		t.Parallel()
		res := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress: "contact@boutique.fr",
			Subject:     "Facture 8821",
			TextBody:    "Montant: 49,90 EUR",
		})
		// Subject Facture (+40) + labeled total (+30) = 70
		if res.PurchaseBaseScore != 70 || res.PurchaseKind != PurchaseKindReceipt {
			t.Fatalf("got %+v, want PurchaseBaseScore=70 kind=receipt", res)
		}
	})

	t.Run("Track A unfetched BODYSTRUCTURE PDF filename scores +45 and exempts list penalty", func(t *testing.T) {
		t.Parallel()
		bs := &imap.BodyStructureMultiPart{
			Subtype: "mixed",
			Children: []imap.BodyStructure{
				&imap.BodyStructureSinglePart{Type: "text", Subtype: "plain"},
				&imap.BodyStructureSinglePart{
					Type:    "application",
					Subtype: "pdf",
					Extended: &imap.BodyStructureSinglePartExt{
						Disposition: &imap.BodyStructureDisposition{
							Value:  "attachment",
							Params: map[string]string{"FILENAME": "Facture_2026_09.pdf"},
						},
					},
				},
			},
		}
		bsJSON := encodeBodyStructure(bs)
		if !strings.Contains(bsJSON, `"filename":"Facture_2026_09.pdf"`) {
			t.Fatalf("encodeBodyStructure did not preserve Content-Disposition filename: %s", bsJSON)
		}
		res := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress:       "receipts@merchant.example",
			Subject:           "Monthly statement",
			ListUnsubscribe:   "<https://merchant.example/unsub>",
			BodyStructureJSON: bsJSON,
		})
		// Moderate subject (+20) + receipts@ (+25) + receipt PDF (+45), list penalty exempt = 90
		if res.PurchaseBaseScore != 90 || res.PurchaseKind != PurchaseKindReceipt {
			t.Fatalf("got %+v, want PurchaseBaseScore=90 kind=receipt", res)
		}
	})

	t.Run("Track B shipping update via ParcelDelivery and carrier", func(t *testing.T) {
		t.Parallel()
		res := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress: "shipping@ups.com",
			Subject:     "Your package is out for delivery",
			TextBody:    "Track your package using Tracking #1Z999AA10123456784.",
			Schema:      PurchaseSchemaSignals{HasParcelDelivery: true},
		})
		// Track B: ParcelDelivery (+70) + subject (+40) + shipping/carrier (+30) + tracking cue (+25) = 165
		if res.ShippingBaseScore != 165 || res.PurchaseBaseScore != 0 || res.PurchaseKind != PurchaseKindShipping {
			t.Fatalf("got %+v, want ShippingBaseScore=165 PurchaseBaseScore=0 kind=shipping", res)
		}
	})

	t.Run("Negatives block promos, abandoned carts, newsletters with bare prices, and Gmail promo cards", func(t *testing.T) {
		t.Parallel()
		promo := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress:     "deals@store.example",
			Subject:         "Flash sale: 40% off your order — $19.99 deals!",
			TextBody:        "Use promo code SAVE40. Shop now! Total savings $40.00.",
			ListUnsubscribe: "<https://store.example/unsub>",
			Schema:          PurchaseSchemaSignals{HasGmailPromoAnnotation: true},
		})
		if promo.PurchaseBaseScore >= PurchasesScoreThreshold || promo.PurchaseKind != PurchaseKindNone {
			t.Fatalf("promo should be rejected, got %+v", promo)
		}

		abandonedCart := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress:     "orders@store.example",
			Subject:         "Still thinking about items left in your cart?",
			TextBody:        "Items in your cart: $59.00. Free shipping on orders over $50.",
			ListUnsubscribe: "<https://store.example/unsub>",
		})
		if abandonedCart.PurchaseBaseScore >= PurchasesScoreThreshold || abandonedCart.PurchaseKind != PurchaseKindNone {
			t.Fatalf("abandoned cart should be rejected, got %+v", abandonedCart)
		}

		newsletterWithPrice := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress:     "editor@weekly.example",
			Subject:         "This week in gadgets",
			TextBody:        "The new headphones launch at $299.00 or CHF 275.00.",
			ListID:          "Weekly Gadgets <gadgets.weekly.example>",
			ListUnsubscribe: "<https://weekly.example/unsub>",
		})
		// Bare currency (+10) - bulk list (-35) = -25
		if newsletterWithPrice.PurchaseBaseScore != -25 || newsletterWithPrice.PurchaseKind != PurchaseKindNone {
			t.Fatalf("newsletter with bare price: got %+v, want -25 / none", newsletterWithPrice)
		}

		// Genuine receipt with footer upsell ("promo code" / "10% off") must NOT be penalized -45.
		receiptWithFooterPromo := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress: "orders@shop.example",
			Subject:     "Your receipt from Shop #901",
			TextBody:    "Total charged: $49.99\n\nP.S. Use promo code THANKS10 for 10% off your next order!",
		})
		if receiptWithFooterPromo.PurchaseBaseScore != 95 || receiptWithFooterPromo.PurchaseKind != PurchaseKindReceipt {
			t.Fatalf("receipt with footer promo upsell should not be penalized, got %+v", receiptWithFooterPromo)
		}

		// Word boundaries prevent "enviado" matching inside "reenviado" (Spanish "forwarded").
		forwarded := ClassifyPurchase(PurchaseClassificationInput{
			FromAddress: "colleague@company.example",
			Subject:     "Reenviado: notas de la reunión",
			TextBody:    "Te reenvío las notas de hoy.",
		})
		if forwarded.ShippingBaseScore != 0 || forwarded.PurchaseKind != PurchaseKindNone {
			t.Fatalf("Reenviado should not trigger shipping phrase enviado, got %+v", forwarded)
		}
	})
}

func TestPurchaseFeedbackLearningAndDecisions(t *testing.T) {
	t.Parallel()

	// Normal merchant exact-sender progression & opposite-direction neutralize.
	sender := "orders@localroaster.example"
	if got := NextPurchaseFeedbackBias(sender, 0, MailViewOverrideAdd); got != 1 {
		t.Fatalf("0 + add = %d, want 1", got)
	}
	if got := NextPurchaseFeedbackBias(sender, 1, MailViewOverrideAdd); got != 2 {
		t.Fatalf("1 + add = %d, want 2", got)
	}
	if got := NextPurchaseFeedbackBias(sender, 2, MailViewOverrideAdd); got != 2 {
		t.Fatalf("2 + add = %d, want 2 (clamped)", got)
	}
	if got := NextPurchaseFeedbackBias(sender, 2, MailViewOverrideRemove); got != 0 {
		t.Fatalf("2 + remove (opposite) = %d, want 0 (instant-neutralize)", got)
	}
	if got := NextPurchaseFeedbackBias(sender, 0, MailViewOverrideRemove); got != -1 {
		t.Fatalf("0 + remove = %d, want -1", got)
	}
	if got := NextPurchaseFeedbackBias(sender, -1, MailViewOverrideRemove); got != -2 {
		t.Fatalf("-1 + remove = %d, want -2", got)
	}
	if got := NextPurchaseFeedbackBias(sender, -2, MailViewOverrideAdd); got != 0 {
		t.Fatalf("-2 + add (opposite) = %d, want 0 (instant-neutralize)", got)
	}

	// Score deltas for normal sender.
	if d := PurchaseFeedbackScoreDelta(sender, 1); d != 25 {
		t.Fatalf("delta(+1) = %d, want 25", d)
	}
	if d := PurchaseFeedbackScoreDelta(sender, 2); d != 65 {
		t.Fatalf("delta(+2) = %d, want 65", d)
	}
	if d := PurchaseFeedbackScoreDelta(sender, -1); d != -30 {
		t.Fatalf("delta(-1) = %d, want -30", d)
	}
	if d := PurchaseFeedbackScoreDelta(sender, -2); d != -85 {
		t.Fatalf("delta(-2) = %d, want -85", d)
	}

	// +2 pulls normal mail (0 + 65 >= 60) but STILL rejects -60 Gmail promo card (-60 + 65 = 5 < 60).
	if matched, _ := EvaluatePurchaseDecision(sender, 0, 0, 2, true); !matched {
		t.Fatal("bias +2 should pull normal mail into Purchases")
	}
	if matched, _ := EvaluatePurchaseDecision(sender, -60, -60, 2, true); matched {
		t.Fatal("bias +2 must still reject -60 Gmail promo card")
	}
	// -2 suppresses even +80 schema.org Order (80 - 85 = -5 < 60).
	if matched, _ := EvaluatePurchaseDecision(sender, 80, 0, -2, true); matched {
		t.Fatal("bias -2 should suppress +80 schema.org Order")
	}

	// Shared payment processors & consumer webmail capped to [-1, +1] / +/-15.
	for _, capped := range []string{
		"service@paypal.com",
		"receipts@stripe.com",
		"noreply@messaging.squareup.com",
		"venmo@venmo.com",
		"mailer@shopify.com",
		"friend@gmail.com",
		"alice@icloud.com",
		"bob@proton.me",
	} {
		if got := NextPurchaseFeedbackBias(capped, 1, MailViewOverrideAdd); got != 1 {
			t.Fatalf("%s: 1 + add = %d, want 1 (capped)", capped, got)
		}
		if got := NextPurchaseFeedbackBias(capped, -1, MailViewOverrideRemove); got != -1 {
			t.Fatalf("%s: -1 + remove = %d, want -1 (capped)", capped, got)
		}
		if d := PurchaseFeedbackScoreDelta(capped, 2); d != 15 {
			t.Fatalf("%s: delta(+2) = %d, want 15", capped, d)
		}
		if d := PurchaseFeedbackScoreDelta(capped, -2); d != -15 {
			t.Fatalf("%s: delta(-2) = %d, want -15", capped, d)
		}
		// Forwarded receipt from friend@gmail.com (+1 -> +15) must never pull regular personal mail (score 0).
		if matched, _ := EvaluatePurchaseDecision(capped, 0, 0, 1, true); matched {
			t.Fatalf("%s: capped +15 must not pull score-0 mail into Purchases", capped)
		}
		// Removing one PayPal alert (-1 -> -15) must not block real +80 PayPal receipt.
		if matched, _ := EvaluatePurchaseDecision(capped, 80, 0, -1, true); !matched {
			t.Fatalf("%s: capped -15 must not block +80 receipt", capped)
		}
	}

	// Shipping opt-out routes pure shipping between Purchases and Notifications cleanly.
	autoP, shipToN := EvaluatePurchaseDecision("shipping@ups.com", 0, 70, 0, true)
	if !autoP || shipToN {
		t.Fatalf("includeShipping=true: got (%v, %v), want (true, false)", autoP, shipToN)
	}
	viewsOn := ClassifyBuiltInViews(BuiltInViewClassificationInput{
		FromAddress:                   "shipping@ups.com",
		AutoMatchedPurchases:          autoP,
		ShippingRoutedToNotifications: shipToN,
	})
	if len(viewsOn) != 1 || viewsOn[0] != MailViewPurchases {
		t.Fatalf("includeShipping=true views = %v, want [purchases]", viewsOn)
	}

	autoP, shipToN = EvaluatePurchaseDecision("shipping@ups.com", 0, 70, 0, false)
	if autoP || !shipToN {
		t.Fatalf("includeShipping=false: got (%v, %v), want (false, true)", autoP, shipToN)
	}
	viewsOff := ClassifyBuiltInViews(BuiltInViewClassificationInput{
		FromAddress:                   "shipping@ups.com",
		AutoMatchedPurchases:          autoP,
		ShippingRoutedToNotifications: shipToN,
	})
	if len(viewsOff) != 1 || viewsOff[0] != MailViewNotifications {
		t.Fatalf("includeShipping=false views = %v, want [notifications]", viewsOff)
	}

	// Auto-matched Purchases from noreply@ suppresses auto Notifications.
	viewsSuppressed := ClassifyBuiltInViews(BuiltInViewClassificationInput{
		FromAddress:          "noreply@shop.example",
		AutoSubmittedKind:    AutoSubmittedGenerated,
		AutoMatchedPurchases: true,
	})
	if len(viewsSuppressed) != 1 || viewsSuppressed[0] != MailViewPurchases {
		t.Fatalf("auto Purchases should suppress auto Notifications, got %v", viewsSuppressed)
	}
}
