package contacts_test

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"os"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"golang.org/x/image/bmp"
)

func contactPhotoPNG(t *testing.T, shade color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	img.SetNRGBA(0, 0, shade)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func TestContactPhotoRoundTrip(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	initial := contactPhotoPNG(t, color.NRGBA{R: 255, A: 255})
	replacement := contactPhotoPNG(t, color.NRGBA{B: 255, A: 255})
	encode := base64.StdEncoding.EncodeToString
	const dataURI = "data:image/png;base64,"
	var bitmap bytes.Buffer
	if err := bmp.Encode(&bitmap, image.NewRGBA(image.Rect(0, 0, 2, 2))); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range []struct{ name, ending, photoHead string }{
		{"v3", "\r\n", "PHOTO;ENCODING=b;TYPE=PNG:"},
		{"v4", "\n", "PHOTO:" + dataURI},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			source, err := os.ReadFile("testdata/" + fixture.name + ".vcf")
			if err != nil {
				t.Fatal(err)
			}
			// Use a valid folded image in the native-format fixture.
			prefix, _, _ := strings.Cut(string(source), "PHOTO")
			payload := encode(initial)
			photoHead, folding := fixture.photoHead, " "
			if fixture.name == "v3" {
				photoHead, folding = "PHOTO;ENCODING=BASE64;TYPE=PNG:", "  "
				payload = base64.RawStdEncoding.EncodeToString(initial)
			}
			unsupportedPhoto := "PHOTO;ENCODING=b;TYPE=BMP:" + encode(bitmap.Bytes())
			if fixture.name == "v4" {
				unsupportedPhoto = "PHOTO:data:image/bmp;base64," + encode(bitmap.Bytes())
			}
			original := prefix + strings.Join([]string{
				unsupportedPhoto,
				"item7." + photoHead + payload[:32],
				folding + payload[32:],
				"item7.X-ABLABEL:Portrait",
				"PHOTO;VALUE=uri:https://example.test/portrait",
				"END:VCARD",
				"",
			}, fixture.ending)

			headers := apiclient.SameOriginHeaders(f.TI)
			resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": fixture.name}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 201, "")
			book := apiclient.Decode[struct{ ID string }](t, body)
			listPath := addressBooksPath + "/" + book.ID + "/contacts"
			resp, body = apiclient.DoJSON(t, f.TI, "POST", listPath, map[string]string{
				"first_name": "Mary", "last_name": "Example", "photo": dataURI + encode(replacement),
			}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 201, "")
			type cardPhoto struct {
				ID       string
				PhotoURL string `json:"photo_url"`
				HasPhoto bool   `json:"has_photo"`
			}
			created := apiclient.Decode[cardPhoto](t, body)
			checkImage := func(photoURL string, want []byte) {
				t.Helper()
				if photoURL == "" {
					t.Fatal("Contact did not advertise a photo")
				}
				resp, body := apiclient.DoJSON(t, f.TI, "GET", photoURL, nil, f.AliceCookie, nil)
				if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "image/png" ||
					resp.Header.Get("Content-Disposition") != "inline" || resp.Header.Get("Content-Security-Policy") != "default-src 'none'; sandbox" ||
					!strings.Contains(resp.Header.Get("Cache-Control"), "no-store") || !bytes.Equal(body, want) {
					t.Fatalf("unexpected photo response: %d %v", resp.StatusCode, resp.Header)
				}
			}
			checkImage(created.PhotoURL, replacement)
			if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", original, created.ID); err != nil {
				t.Fatal(err)
			}
			path := contactsPath + "/" + created.ID
			resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			checkImage(apiclient.Decode[cardPhoto](t, body).PhotoURL, initial)

			checkList := func(wantPhotoURL string) {
				t.Helper()
				for _, sort := range []string{"first", "last"} {
					r, b := apiclient.DoJSON(t, f.TI, "GET", listPath+"?sort="+sort, nil, f.AliceCookie, nil)
					apiclient.AssertStatus(t, r, b, 200, "")
					items := apiclient.Decode[struct{ Items []cardPhoto }](t, b).Items
					if len(items) != 1 || items[0].PhotoURL != wantPhotoURL {
						t.Fatalf("Contact list has wrong photo: %s", b)
					}
				}
			}
			checkList(apiclient.Decode[cardPhoto](t, body).PhotoURL)
			// An external photo remains editable and text containing ".photo:"
			// should not advertise a thumbnail or fetch it from another origin.
			uriOnly := prefix + strings.Join([]string{
				"URL:https://studio.photo:8443",
				"PHOTO;VALUE=uri:https://example.test/portrait",
				"END:VCARD",
				"",
			}, fixture.ending)
			if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", uriOnly, created.ID); err != nil {
				t.Fatal(err)
			}
			resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 200, "")
			if detail := apiclient.Decode[cardPhoto](t, body); !detail.HasPhoto || detail.PhotoURL != "" {
				t.Fatalf("URI-only photo must stay editable without a thumbnail URL: %s", body)
			}
			checkList("")
			if _, err := f.TI.DB.Writer().ExecContext(t.Context(), "UPDATE contacts SET card = ? WHERE id = ?", original, created.ID); err != nil {
				t.Fatal(err)
			}
			rawCard := func() string {
				t.Helper()
				r, b := apiclient.DoJSON(t, f.TI, "GET", path+"/vcard", nil, f.AliceCookie, nil)
				apiclient.AssertStatus(t, r, b, 200, "")
				if r.Header.Get("ETag") != headers["If-Match"] {
					t.Fatalf("unexpected vCard ETag: %v", r.Header)
				}
				return apiclient.Decode[struct{ VCard string }](t, b).VCard
			}

			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"department": "Research"}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			edited := strings.Replace(original, "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1)
			if got := rawCard(); got != edited {
				t.Fatalf("unrelated edit changed native vCard content: %q", got)
			}
			for _, bad := range []string{
				"data:image/svg+xml;base64,PHN2Zz4=",
				"data:image/png;base64,not-base64",
				"data:image/jpeg;base64," + encode(initial),
				dataURI + encode(initial[:33]),
			} {
				resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"photo": bad, "department": "Discard"}, f.AliceCookie, headers)
				apiclient.AssertStatus(t, resp, body, 422, "invalid_contact_photo")
				if !strings.Contains(string(body), "JPEG or PNG") || rawCard() != edited {
					t.Fatalf("invalid photo did not leave the last saved card and an actionable error: %s", body)
				}
			}

			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"photo": dataURI + encode(replacement)}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			photoURL := apiclient.Decode[cardPhoto](t, body).PhotoURL
			checkImage(photoURL, replacement)
			checkList(photoURL)
			canonical := rawCard()
			unfolded := strings.ReplaceAll(canonical, fixture.ending+" ", "")
			withoutPhoto := strings.Replace(unfolded, fixture.photoHead+encode(replacement)+fixture.ending, "", 1)
			want := strings.Replace(strings.ReplaceAll(prefix, fixture.ending+" ", ""), "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1) +
				"END:VCARD" + fixture.ending
			if unfolded == withoutPhoto || withoutPhoto != want {
				t.Fatalf("replacement did not preserve other content and use the native PHOTO form: %q", canonical)
			}
			for _, line := range strings.Split(canonical, fixture.ending) {
				if len(line) > 75 {
					t.Fatalf("PHOTO line exceeds 75 bytes: %q", line)
				}
			}
			resp, body = apiclient.DoJSON(t, f.TI, "PATCH", path, map[string]string{"photo": ""}, f.AliceCookie, headers)
			apiclient.AssertStatus(t, resp, body, 200, "")
			headers["If-Match"] = resp.Header.Get("ETag")
			if apiclient.Decode[cardPhoto](t, body).PhotoURL != "" || rawCard() != strings.Replace(prefix, "ORG:Example Inc;Engineering", "ORG:Example Inc;Research", 1)+"END:VCARD"+fixture.ending {
				t.Fatal("removing the photo changed unrelated vCard content or left a photo")
			}
			checkList("")
			resp, body = apiclient.DoJSON(t, f.TI, "GET", photoURL, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, resp, body, 404, "not_found")
		})
	}
}

func TestContactSearchHitPhotoURL(t *testing.T) {
	t.Parallel()
	f := newSingleUserContactsFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", addressBooksPath, map[string]string{"name": "Photos"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	book := apiclient.Decode[struct{ ID string }](t, body)
	listPath := addressBooksPath + "/" + book.ID + "/contacts"
	type created struct {
		ID       string
		PhotoURL string `json:"photo_url"`
	}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", listPath, map[string]string{
		"first_name": "Pictured", "last_name": "Searchable",
		"photo": "data:image/png;base64," + base64.StdEncoding.EncodeToString(contactPhotoPNG(t, color.NRGBA{G: 255, A: 255})),
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	withPhoto := apiclient.Decode[created](t, body)
	resp, body = apiclient.DoJSON(t, f.TI, "POST", listPath, map[string]string{
		"first_name": "Plain", "last_name": "Searchable",
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 201, "")
	withoutPhoto := apiclient.Decode[created](t, body)
	if withPhoto.PhotoURL == "" || withoutPhoto.PhotoURL != "" {
		t.Fatalf("created photo URLs: with=%q without=%q", withPhoto.PhotoURL, withoutPhoto.PhotoURL)
	}

	resp, body = apiclient.DoJSON(t, f.TI, "GET", contactSearchPath+"?q=searchable", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	page := apiclient.Decode[struct {
		Items []map[string]any `json:"items"`
	}](t, body)
	hits := map[string]map[string]any{}
	for _, hit := range page.Items {
		hits[hit["id"].(string)] = hit
	}
	if got := hits[withPhoto.ID]["photo_url"]; got != withPhoto.PhotoURL {
		t.Fatalf("hit photo_url = %v, want %q", got, withPhoto.PhotoURL)
	}
	if hit, ok := hits[withoutPhoto.ID]; !ok {
		t.Fatalf("Contact without a photo was not found: %s", body)
	} else if _, has := hit["photo_url"]; has {
		t.Fatalf("hit without a photo carries photo_url: %v", hit)
	}
}
