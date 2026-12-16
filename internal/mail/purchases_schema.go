package mail

import (
	"bytes"
	"encoding/json"
	"io"
	"strconv"
	"strings"
	"unicode"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

const (
	// Resource caps for raw-HTML schema.org extraction (ADR-0005 / #930 / #938).
	maxPurchaseSchemaHTMLBytes     = 512 << 10 // 512 KiB HTML scan cap
	maxPurchaseSchemaJSONLDBlocks  = 8         // at most 8 JSON-LD script blocks
	maxPurchaseSchemaJSONLDBytes   = 64 << 10  // 64 KiB per JSON-LD script block
	maxPurchaseSchemaDepth         = 32        // recursion / nesting depth cap
)

// PurchaseSchemaSignals summarizes purchase, shipping, and promotional
// schema.org annotations extracted from raw MIME HTML prior to display
// sanitization.
type PurchaseSchemaSignals struct {
	// HasOrderOrInvoiceWithPrice is true when a top-level (or non-ParcelDelivery-
	// only) schema.org Order or Invoice carries price/total/payment amount fields.
	HasOrderOrInvoiceWithPrice bool
	// HasOrderOrInvoiceNoPrice is true when a top-level Order or Invoice lacks
	// price fields (for example order cancellations or refunds).
	HasOrderOrInvoiceNoPrice bool
	// HasPaidReservation is true when FlightReservation, LodgingReservation,
	// TrainReservation, BusReservation, or EventReservation carries a non-zero
	// totalPrice/price or priceCurrency (free RSVPs stay false).
	HasPaidReservation bool
	// HasParcelDelivery is true when a schema.org ParcelDelivery node is present.
	HasParcelDelivery bool
	// HasGmailPromoAnnotation is true when Gmail Promotions Tab annotations
	// (PromotionCard, DiscountOffer, DealBadge) appear anywhere in JSON-LD or
	// Microdata.
	HasGmailPromoAnnotation bool
}

// HasOrderOrInvoice reports whether any top-level Order or Invoice schema.org
// signal was detected (exempts bulk list header negative penalty).
func (s PurchaseSchemaSignals) HasOrderOrInvoice() bool {
	return s.HasOrderOrInvoiceWithPrice || s.HasOrderOrInvoiceNoPrice
}

// ExtractPurchaseSchemaSignals extracts schema.org JSON-LD (single object,
// top-level array, @graph) and Microdata signals from raw UTF-8 MIME HTML
// before display sanitization strips <script> and Microdata attributes.
//
// Enforces strict bounds: 512 KiB HTML, at most 8 JSON-LD blocks at 64 KiB
// each, depth 32, and at most one lightweight malformed-JSON cleanup pass.
func ExtractPurchaseSchemaSignals(rawHTML string) PurchaseSchemaSignals {
	var out PurchaseSchemaSignals
	if strings.TrimSpace(rawHTML) == "" {
		return out
	}
	if len(rawHTML) > maxPurchaseSchemaHTMLBytes {
		rawHTML = rawHTML[:maxPurchaseSchemaHTMLBytes]
	}

	tok := html.NewTokenizer(strings.NewReader(rawHTML))

	type microdataFrame struct {
		elemDepth           int
		types               []string
		isPartOfOrder       bool
		insideParcel        bool
		hasPriceField       bool
		hasNonZeroPrice     bool
		hasExplicitZero     bool
		hasPriceCurrency    bool
		hasOrderOrPayField  bool
	}

	type propCapture struct {
		elemDepth int
		props     []string
		frameIdx  int
		buf       strings.Builder
	}

	var (
		jsonLDBlocks  int
		inJSONLD      bool
		jsonLDBuf     bytes.Buffer
		jsonLDOverCap bool

		elemDepth         int
		nonTextTagDepth   int
		scopeStack        []microdataFrame
		ignoredScopeDepth int
		activeCapture     *propCapture
	)

	finalizeFrame := func(f microdataFrame) {
		for _, typ := range f.types {
			applySchemaNodeSignals(&out, typ, f.insideParcel && f.isPartOfOrder, f.hasPriceField, f.hasNonZeroPrice, f.hasExplicitZero, f.hasPriceCurrency, f.hasOrderOrPayField)
		}
	}

	recordMicrodataProp := func(frameIdx int, props []string, val string) {
		if frameIdx < 0 || frameIdx >= len(scopeStack) {
			return
		}
		f := &scopeStack[frameIdx]
		trimmed := strings.TrimSpace(val)
		for _, p := range props {
			switch strings.ToLower(p) {
			case "price", "totalprice", "totalpaymentdue", "minimumpaymentdue", "amount":
				if trimmed != "" {
					f.hasPriceField = true
					if isZeroNumericString(trimmed) {
						f.hasExplicitZero = true
					} else {
						f.hasNonZeroPrice = true
					}
				}
			case "pricecurrency":
				if trimmed != "" {
					f.hasPriceCurrency = true
				}
			case "ordernumber", "confirmationnumber", "paymentmethod", "paymentstatus", "paymentdue", "paymentduedate", "accountid":
				if trimmed != "" {
					f.hasOrderOrPayField = true
				}
			}
		}
	}

	popFramesAbove := func(depth int) {
		for len(scopeStack) > 0 && scopeStack[len(scopeStack)-1].elemDepth > depth {
			f := scopeStack[len(scopeStack)-1]
			scopeStack = scopeStack[:len(scopeStack)-1]
			finalizeFrame(f)
		}
		if activeCapture != nil && activeCapture.elemDepth > depth {
			recordMicrodataProp(activeCapture.frameIdx, activeCapture.props, activeCapture.buf.String())
			activeCapture = nil
		}
		if ignoredScopeDepth > 0 && ignoredScopeDepth > depth {
			ignoredScopeDepth = 0
		}
	}

	for {
		tt := tok.Next()
		switch tt {
		case html.ErrorToken:
			if tok.Err() == io.EOF {
				popFramesAbove(0)
			} else {
				popFramesAbove(0)
			}
			return out

		case html.TextToken:
			if inJSONLD {
				if !jsonLDOverCap {
					text := tok.Raw()
					if jsonLDBuf.Len()+len(text) > maxPurchaseSchemaJSONLDBytes {
						jsonLDOverCap = true
						jsonLDBuf.Reset()
					} else {
						jsonLDBuf.Write(text)
					}
				}
			} else if nonTextTagDepth == 0 && activeCapture != nil && activeCapture.buf.Len() < 128 {
				activeCapture.buf.Write(tok.Text())
			}

		case html.StartTagToken, html.SelfClosingTagToken:
			nameBytes, hasAttr := tok.TagName()
			tagName := strings.ToLower(string(nameBytes))
			isVoid := tt == html.SelfClosingTagToken || isHTMLVoidElement(tagName)

			var (
				scriptType string
				hasScope   bool
				itemType   string
				itemProp   string
				contentVal string
				valueAttr  string
				hrefAttr   string
			)
			for hasAttr {
				var k, v []byte
				k, v, hasAttr = tok.TagAttr()
				key := strings.ToLower(string(k))
				switch key {
				case "type":
					scriptType = string(v)
				case "itemscope":
					hasScope = true
				case "itemtype":
					itemType = string(v)
				case "itemprop":
					itemProp = string(v)
				case "content":
					contentVal = string(v)
				case "value":
					valueAttr = string(v)
				case "href":
					hrefAttr = string(v)
				}
			}

			if (tagName == "script" || tagName == "style") && !isVoid {
				if tagName == "script" && isJSONLDMimeType(scriptType) && jsonLDBlocks < maxPurchaseSchemaJSONLDBlocks {
					jsonLDBlocks++
					inJSONLD = true
					jsonLDOverCap = false
					jsonLDBuf.Reset()
				}
				nonTextTagDepth++
				elemDepth++
				continue
			}

			curDepth := elemDepth + 1
			if !isVoid {
				elemDepth = curDepth
			}

			props := splitSpaceTokens(itemProp)
			if ignoredScopeDepth > 0 {
				continue
			}
			// Record itemprop on parent scope if any (when this tag itself is a prop
			// or nested itemscope like itemprop="partOfOrder").
			parentIdx := len(scopeStack) - 1
			if len(props) > 0 && parentIdx >= 0 && !hasScope {
				val := contentVal
				if val == "" {
					val = valueAttr
				}
				if val == "" {
					val = hrefAttr
				}
				if val != "" || isVoid {
					recordMicrodataProp(parentIdx, props, val)
				} else if activeCapture == nil {
					activeCapture = &propCapture{
						elemDepth: curDepth,
						props:     props,
						frameIdx:  parentIdx,
					}
				}
			}

			if hasScope {
				if len(scopeStack) >= maxPurchaseSchemaDepth {
					if !isVoid {
						ignoredScopeDepth = curDepth
					}
					continue
				}
				types := parseMicrodataSchemaTypes(itemType)
				isPartOfOrder := false
				for _, p := range props {
					if strings.EqualFold(p, "partOfOrder") {
						isPartOfOrder = true
						break
					}
				}
				insideParcel := false
				for _, anc := range scopeStack {
					for _, t := range anc.types {
						if t == "parceldelivery" {
							insideParcel = true
							break
						}
					}
				}
				// Also propagate price from nested PriceSpecification / Offer / MonetaryAmount
				// scopes to parent Order/Invoice/Reservation by checking acceptedOffer/priceSpecification.
				frame := microdataFrame{
					elemDepth:     curDepth,
					types:         types,
					isPartOfOrder: isPartOfOrder,
					insideParcel:  insideParcel,
				}
				if isVoid {
					finalizeFrame(frame)
				} else {
					scopeStack = append(scopeStack, frame)
				}
			}

		case html.EndTagToken:
			nameBytes, _ := tok.TagName()
			tagName := strings.ToLower(string(nameBytes))
			if tagName == "script" && inJSONLD {
				inJSONLD = false
				if !jsonLDOverCap && jsonLDBuf.Len() > 0 {
					extractJSONLDBlock(&out, jsonLDBuf.Bytes())
				}
				jsonLDBuf.Reset()
				jsonLDOverCap = false
			}
			if (tagName == "script" || tagName == "style") && nonTextTagDepth > 0 {
				nonTextTagDepth--
			}
			if !isHTMLVoidElement(tagName) {
				if activeCapture != nil && activeCapture.elemDepth == elemDepth {
					recordMicrodataProp(activeCapture.frameIdx, activeCapture.props, activeCapture.buf.String())
					activeCapture = nil
				}
				// If a closing nested scope carried price info (e.g. MonetaryAmount / Offer / PriceSpecification),
				// bubble its price presence to its immediate parent Order/Invoice/Reservation scope.
				if len(scopeStack) > 0 && scopeStack[len(scopeStack)-1].elemDepth == elemDepth {
					closed := scopeStack[len(scopeStack)-1]
					scopeStack = scopeStack[:len(scopeStack)-1]
					if len(scopeStack) > 0 && isPriceWrapperMicrodataType(closed.types) {
						parent := &scopeStack[len(scopeStack)-1]
						if closed.hasPriceField {
							parent.hasPriceField = true
						}
						if closed.hasNonZeroPrice {
							parent.hasNonZeroPrice = true
						}
						if closed.hasExplicitZero && !closed.hasNonZeroPrice {
							parent.hasExplicitZero = true
						}
						if closed.hasPriceCurrency {
							parent.hasPriceCurrency = true
						}
					}
					finalizeFrame(closed)
				}
				if elemDepth > 0 {
					elemDepth--
				}
				popFramesAbove(elemDepth)
			}
		}
	}
}

func isHTMLVoidElement(tag string) bool {
	switch atom.Lookup([]byte(tag)) {
	case atom.Area, atom.Base, atom.Br, atom.Col, atom.Embed, atom.Hr, atom.Img,
		atom.Input, atom.Link, atom.Meta, atom.Param, atom.Source, atom.Track, atom.Wbr:
		return true
	default:
		return false
	}
}

func isJSONLDMimeType(raw string) bool {
	mediaType := strings.TrimSpace(raw)
	if idx := strings.IndexByte(mediaType, ';'); idx >= 0 {
		mediaType = strings.TrimSpace(mediaType[:idx])
	}
	return strings.EqualFold(mediaType, "application/ld+json")
}

func splitSpaceTokens(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	return strings.Fields(raw)
}

func parseMicrodataSchemaTypes(raw string) []string {
	tokens := splitSpaceTokens(raw)
	if len(tokens) == 0 {
		return nil
	}
	var out []string
	for _, tok := range tokens {
		if norm := normalizeSchemaOrgURLType(tok); norm != "" {
			out = append(out, norm)
		}
	}
	return out
}

func normalizeSchemaOrgURLType(raw string) string {
	s := strings.TrimSpace(raw)
	lower := strings.ToLower(s)
	var rest string
	switch {
	case strings.HasPrefix(lower, "https://schema.org/"):
		rest = lower[len("https://schema.org/"):]
	case strings.HasPrefix(lower, "http://schema.org/"):
		rest = lower[len("http://schema.org/"):]
	case strings.HasPrefix(lower, "//schema.org/"):
		rest = lower[len("//schema.org/"):]
	case strings.HasPrefix(lower, "https://www.schema.org/"):
		rest = lower[len("https://www.schema.org/"):]
	case strings.HasPrefix(lower, "http://www.schema.org/"):
		rest = lower[len("http://www.schema.org/"):]
	default:
		return ""
	}
	rest = strings.Trim(rest, "/# ")
	if idx := strings.LastIndexAny(rest, "/#"); idx >= 0 {
		rest = rest[idx+1:]
	}
	return rest
}

func normalizeJSONLDType(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "://") || strings.HasPrefix(lower, "//") {
		return normalizeSchemaOrgURLType(s)
	}
	if strings.HasPrefix(lower, "schema:") {
		return strings.TrimSpace(lower[len("schema:"):])
	}
	return lower
}

func isPriceWrapperMicrodataType(types []string) bool {
	if len(types) == 0 {
		return true // untyped nested itemscope like itemprop="acceptedOffer"
	}
	for _, t := range types {
		switch t {
		case "offer", "pricespecification", "monetaryamount", "compoundpricespecification", "unitpricespecification":
			return true
		}
	}
	return false
}

func extractJSONLDBlock(out *PurchaseSchemaSignals, raw []byte) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || len(trimmed) > maxPurchaseSchemaJSONLDBytes {
		return
	}

	var parsed any
	if err := decodeJSONBounded(trimmed, &parsed); err != nil {
		// Exactly ONE lightweight malformed-JSON cleanup pass.
		cleaned := cleanupMalformedJSONLD(trimmed)
		if len(cleaned) == 0 || len(cleaned) > maxPurchaseSchemaJSONLDBytes {
			return
		}
		if err2 := decodeJSONBounded(cleaned, &parsed); err2 != nil {
			return
		}
	}

	walkJSONLDNode(out, parsed, false, 0)
}

func decodeJSONBounded(data []byte, dst *any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	return dec.Decode(dst)
}

// cleanupMalformedJSONLD performs one lightweight, single-pass cleanup of
// common malformed JSON-LD patterns found in real transactional emails:
// UTF-8 BOM, HTML comment / CDATA wrappers, trailing commas before } or ],
// and unescaped control characters inside JSON string literals.
func cleanupMalformedJSONLD(raw []byte) []byte {
	s := bytes.TrimSpace(raw)
	// Strip UTF-8 BOM.
	s = bytes.TrimPrefix(s, []byte{0xEF, 0xBB, 0xBF})
	s = bytes.TrimSpace(s)
	// Strip HTML comment wrappers (<!-- ... -->) or CDATA (<![CDATA[ ... ]]>).
	if bytes.HasPrefix(s, []byte("<!--")) {
		s = bytes.TrimPrefix(s, []byte("<!--"))
		s = bytes.TrimSpace(s)
		if idx := bytes.LastIndex(s, []byte("-->")); idx >= 0 {
			s = bytes.TrimSpace(s[:idx])
		}
	}
	if bytes.HasPrefix(s, []byte("<![CDATA[")) {
		s = bytes.TrimPrefix(s, []byte("<![CDATA["))
		s = bytes.TrimSpace(s)
		if idx := bytes.LastIndex(s, []byte("]]>")); idx >= 0 {
			s = bytes.TrimSpace(s[:idx])
		}
	}
	if len(s) == 0 {
		return nil
	}

	// Single scan: escape raw control chars inside strings and drop trailing commas.
	out := make([]byte, 0, len(s))
	inString := false
	escaped := false
	for i := 0; i < len(s); i++ {
		b := s[i]
		if inString {
			if escaped {
				out = append(out, b)
				escaped = false
				continue
			}
			switch b {
			case '\\':
				out = append(out, b)
				escaped = true
			case '"':
				out = append(out, b)
				inString = false
			case '\n':
				out = append(out, '\\', 'n')
			case '\r':
				out = append(out, '\\', 'r')
			case '\t':
				out = append(out, '\\', 't')
			default:
				if b < 0x20 {
					out = append(out, ' ')
				} else {
					out = append(out, b)
				}
			}
			continue
		}

		if b == '"' {
			inString = true
			out = append(out, b)
			continue
		}
		if b == ',' {
			// Look ahead past whitespace for '}' or ']'.
			j := i + 1
			for j < len(s) && (s[j] == ' ' || s[j] == '\t' || s[j] == '\n' || s[j] == '\r') {
				j++
			}
			if j < len(s) && (s[j] == '}' || s[j] == ']') {
				continue // drop trailing comma
			}
		}
		out = append(out, b)
	}
	return out
}

func walkJSONLDNode(out *PurchaseSchemaSignals, node any, insideParcelPartOfOrder bool, depth int) {
	if node == nil || depth >= maxPurchaseSchemaDepth {
		return
	}
	switch v := node.(type) {
	case []any:
		for _, item := range v {
			walkJSONLDNode(out, item, insideParcelPartOfOrder, depth+1)
		}
	case map[string]any:
		types := extractJSONLDTypes(v)
		isParcel := false
		for _, typ := range types {
			if typ == "parceldelivery" {
				isParcel = true
			}
		}

		hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency, hasOrderOrPay := inspectJSONLDPriceAndOrderFields(v, depth)
		for _, typ := range types {
			applySchemaNodeSignals(out, typ, insideParcelPartOfOrder, hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency, hasOrderOrPay)
		}

		// Recurse into @graph and nested objects/arrays.
		for k, child := range v {
			if k == "@context" || k == "@type" || k == "@id" {
				continue
			}
			childInsidePartOfOrder := insideParcelPartOfOrder || (isParcel && strings.EqualFold(k, "partOfOrder"))
			walkJSONLDNode(out, child, childInsidePartOfOrder, depth+1)
		}
	}
}

func extractJSONLDTypes(m map[string]any) []string {
	raw, ok := m["@type"]
	if !ok {
		raw, ok = m["type"]
		if !ok {
			return nil
		}
	}
	var out []string
	switch v := raw.(type) {
	case string:
		if norm := normalizeJSONLDType(v); norm != "" {
			out = append(out, norm)
		}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok {
				if norm := normalizeJSONLDType(s); norm != "" {
					out = append(out, norm)
				}
			}
		}
	}
	return out
}

func inspectJSONLDPriceAndOrderFields(m map[string]any, depth int) (hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency, hasOrderOrPay bool) {
	if depth >= maxPurchaseSchemaDepth {
		return false, false, false, false, false
	}
	for k, v := range m {
		switch strings.ToLower(k) {
		case "price", "totalprice", "totalpaymentdue", "minimumpaymentdue", "amount":
			pf, nz, ez, pc := inspectPriceValue(v, depth+1)
			hasPriceField = hasPriceField || pf
			hasNonZeroPrice = hasNonZeroPrice || nz
			hasExplicitZero = hasExplicitZero || ez
			hasPriceCurrency = hasPriceCurrency || pc
		case "pricecurrency":
			if strVal, ok := v.(string); ok && strings.TrimSpace(strVal) != "" {
				hasPriceCurrency = true
			}
		case "ordernumber", "confirmationnumber", "paymentmethod", "paymentstatus", "paymentdue", "paymentduedate", "accountid":
			if !isEmptyJSONValue(v) {
				hasOrderOrPay = true
			}
		case "acceptedoffer", "pricespecification":
			pf, nz, ez, pc := inspectNestedOfferPrice(v, depth+1)
			hasPriceField = hasPriceField || pf
			hasNonZeroPrice = hasNonZeroPrice || nz
			hasExplicitZero = hasExplicitZero || ez
			hasPriceCurrency = hasPriceCurrency || pc
		}
	}
	return hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency, hasOrderOrPay
}

func inspectNestedOfferPrice(v any, depth int) (hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency bool) {
	if v == nil || depth >= maxPurchaseSchemaDepth {
		return false, false, false, false
	}
	switch x := v.(type) {
	case []any:
		for _, item := range x {
			pf, nz, ez, pc := inspectNestedOfferPrice(item, depth+1)
			hasPriceField = hasPriceField || pf
			hasNonZeroPrice = hasNonZeroPrice || nz
			hasExplicitZero = hasExplicitZero || ez
			hasPriceCurrency = hasPriceCurrency || pc
		}
		return hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency
	case map[string]any:
		pf, nz, ez, pc, _ := inspectJSONLDPriceAndOrderFields(x, depth+1)
		return pf, nz, ez, pc
	}
	return false, false, false, false
}

func inspectPriceValue(v any, depth int) (hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency bool) {
	if v == nil || depth >= maxPurchaseSchemaDepth {
		return false, false, false, false
	}
	switch x := v.(type) {
	case json.Number:
		s := strings.TrimSpace(x.String())
		if s == "" {
			return false, false, false, false
		}
		if isZeroNumericString(s) {
			return true, false, true, false
		}
		return true, true, false, false
	case float64:
		if x == 0 {
			return true, false, true, false
		}
		return true, true, false, false
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return false, false, false, false
		}
		if isZeroNumericString(s) {
			return true, false, true, false
		}
		return true, true, false, false
	case map[string]any:
		// e.g. PriceSpecification / MonetaryAmount { "price": "19.99", "priceCurrency": "USD" }
		// or { "value": 19.99, "currency": "USD" }.
		for k, val := range x {
			switch strings.ToLower(k) {
			case "price", "value", "minprice", "maxprice", "amount":
				pf, nz, ez, pc := inspectPriceValue(val, depth+1)
				hasPriceField = hasPriceField || pf
				hasNonZeroPrice = hasNonZeroPrice || nz
				hasExplicitZero = hasExplicitZero || ez
				hasPriceCurrency = hasPriceCurrency || pc
			case "pricecurrency", "currency":
				if strVal, ok := val.(string); ok && strings.TrimSpace(strVal) != "" {
					hasPriceCurrency = true
				}
			}
		}
		return hasPriceField, hasNonZeroPrice, hasExplicitZero, hasPriceCurrency
	}
	return false, false, false, false
}

func isEmptyJSONValue(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x) == ""
	case []any:
		return len(x) == 0
	case map[string]any:
		return len(x) == 0
	default:
		return false
	}
}

func isZeroNumericString(s string) bool {
	var cleaned strings.Builder
	hasDigit := false
	for _, r := range s {
		if unicode.IsDigit(r) {
			hasDigit = true
			cleaned.WriteRune(r)
		} else if r == '.' || r == ',' || r == '-' {
			cleaned.WriteRune(r)
		}
	}
	if !hasDigit {
		// Strings with no digits (e.g. "Free", "Complimentary", "N/A") are not paid amounts.
		return true
	}
	numStr := strings.ReplaceAll(cleaned.String(), ",", ".")
	f, err := strconv.ParseFloat(numStr, 64)
	if err != nil {
		return false
	}
	return f == 0
}

func applySchemaNodeSignals(
	out *PurchaseSchemaSignals,
	typ string,
	nestedPartOfOrder bool,
	hasPriceField bool,
	hasNonZeroPrice bool,
	hasExplicitZero bool,
	hasPriceCurrency bool,
	hasOrderOrPayField bool,
) {
	switch typ {
	case "promotioncard", "discountoffer", "dealbadge":
		out.HasGmailPromoAnnotation = true

	case "parceldelivery":
		out.HasParcelDelivery = true

	case "order", "invoice":
		hasPrice := hasPriceField || hasPriceCurrency
		if nestedPartOfOrder && !hasPrice {
			// Order nested solely inside ParcelDelivery.partOfOrder without a price:
			// 0 on Track A (scored on Track B via ParcelDelivery instead).
			return
		}
		if hasPrice {
			out.HasOrderOrInvoiceWithPrice = true
		} else if !nestedPartOfOrder {
			out.HasOrderOrInvoiceNoPrice = true
		}

	case "flightreservation", "lodgingreservation", "trainreservation", "busreservation", "eventreservation":
		if hasNonZeroPrice || (hasPriceCurrency && !hasExplicitZero) {
			out.HasPaidReservation = true
		}
	}
}
