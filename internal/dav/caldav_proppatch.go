package dav

import (
	"context"
	"encoding/xml"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	calendarServerNamespace = "http://calendarserver.org/ns/"
	appleCalendarNamespace  = "http://apple.com/ns/ical/"
	defaultDAVColor         = "#3b82f6"
)

var appleSymbolicColorPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{0,32}$`)
var appleColorPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$`)

func collectionProperty(namespace, name, value string) Element {
	return Element{XMLName: xml.Name{Space: namespace, Local: name}, Text: value}
}

type calendarPropertyEdit struct {
	property Element
	remove   bool
}

func (d calDAVRequest) proppatch(w http.ResponseWriter, r *http.Request) error {
	doc, _, err := d.readDAVDocument(w, r)
	if err != nil {
		return err
	}
	edits, err := readCalendarPropertyEdits(doc)
	if err != nil {
		return err
	}
	var results []PropertyResult
	var versionTag string
	err = d.handler.store.WriteTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := d.authorizeWrite(ctx, q); err != nil {
			return err
		}
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		versionTag = davCollectionETag(cal)
		if _, err := d.checkDAVIf(r, q, cal, versionTag); err != nil {
			return err
		}
		if status := davPreconditionStatus(r, versionTag, false, false); status != 0 {
			return davFailure{status: status}
		}
		next, evaluated := evaluateCalendarPropertyEdits(cal, edits)
		results = evaluated
		if cal == next {
			return nil
		}
		if err := d.handler.calendar.UpdateDAVCalendarPropertiesTx(ctx, q, calendar.OriginDAV(), cal, calendar.DAVCalendarProperties{
			Name:             next.Name,
			Color:            next.Color,
			DavColorAlpha:    next.DavColorAlpha,
			DavSymbolicColor: next.DavSymbolicColor,
			DavOrder:         next.DavOrder,
		}); err != nil {
			return err
		}
		next.DavRevision++
		versionTag = davCollectionETag(next)
		return nil
	})
	if err != nil {
		return err
	}
	w.Header().Set("ETag", versionTag)
	return WriteXML(w, http.StatusMultiStatus, MultiStatus{
		Responses: []Response{PatchResponse(d.target.href, results)},
	})
}

func readCalendarPropertyEdits(doc Element) ([]calendarPropertyEdit, error) {
	var edits []calendarPropertyEdit
	invalid := davFailure{status: http.StatusBadRequest}
	if doc.XMLName != Property("propertyupdate").XMLName || len(doc.Children) == 0 {
		return nil, invalid
	}
	for _, change := range doc.Children {
		remove := change.XMLName == Property("remove").XMLName
		if (!remove && change.XMLName != Property("set").XMLName) ||
			len(change.Children) != 1 || change.Children[0].XMLName != Property("prop").XMLName ||
			len(change.Children[0].Children) == 0 {
			return nil, invalid
		}
		for _, property := range change.Children[0].Children {
			edits = append(edits, calendarPropertyEdit{property: property, remove: remove})
		}
	}
	return edits, nil
}

func evaluateCalendarPropertyEdits(cal sqlcgen.Calendar, edits []calendarPropertyEdit) (sqlcgen.Calendar, []PropertyResult) {
	next := cal
	results := make([]PropertyResult, 0, len(edits))
	failed := false
	for _, edit := range edits {
		result := applyCalendarPropertyEdit(&next, edit)
		results = append(results, result)
		failed = failed || result.Status != http.StatusOK
	}
	if failed {
		for i := range results {
			if results[i].Status == http.StatusOK {
				results[i].Status = http.StatusFailedDependency
			}
		}
		return cal, results
	}
	return next, results
}

func applyCalendarPropertyEdit(cal *sqlcgen.Calendar, edit calendarPropertyEdit) PropertyResult {
	property := edit.property
	result := PropertyResult{Name: property.XMLName, Status: http.StatusConflict}
	value := strings.TrimSpace(property.Text)
	if len(property.Children) != 0 || (edit.remove && value != "") {
		return result
	}
	switch property.XMLName {
	case Property("displayname").XMLName:
		if edit.remove || value == "" || utf8.RuneCountInString(value) > 128 {
			return result
		}
		cal.Name = value
	case collectionProperty(appleCalendarNamespace, "calendar-color", "").XMLName:
		symbolic := davAttribute(property, "symbolic-color")
		if edit.remove {
			value, symbolic = defaultDAVColor+"FF", ""
		}
		if !appleColorPattern.MatchString(value) || !appleSymbolicColorPattern.MatchString(symbolic) {
			return result
		}
		cal.Color = strings.ToLower(value[:7])
		cal.DavColorAlpha = strings.ToUpper(value[7:])
		cal.DavSymbolicColor = symbolic
	case collectionProperty(appleCalendarNamespace, "calendar-order", "").XMLName:
		order := int64(0)
		if !edit.remove {
			var err error
			order, err = strconv.ParseInt(value, 10, 32)
			if err != nil {
				return result
			}
		}
		cal.DavOrder = order
	default:
		result.Status = http.StatusForbidden
		condition := Property("cannot-modify-protected-property")
		result.Condition = &condition
		return result
	}
	result.Status = http.StatusOK
	return result
}
