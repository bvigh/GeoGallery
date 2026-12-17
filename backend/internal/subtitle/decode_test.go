package subtitle

import (
	"fmt"
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/language"
)

func TestParseLanguage(t *testing.T) {
	for in, want := range map[string]string{
		"en": "en", "EN": "en", "eng": "en", "en-us": "en-US", "en_US": "en-US",
		"hu": "hu", "hun": "hu", "fil": "fil", "es-419": "es-419", "pt-BR": "pt-BR",
		"zh-Hant": "zh-Hant", "zh-hant-hk": "zh-Hant-HK", "sr-Latn": "sr-Latn",
		"iw": "he", // a withdrawn code
	} {
		got, err := ParseLanguage(in)
		require.NoError(t, err, in)
		assert.Equal(t, want, got.String(), in)
	}
	for _, in := range []string{
		"", "e", "english", "xx", "und", "und-Latn", "root", "en US", "en-", "../en",
		"de-1996", "en-US-u-ca-gregory", "en-x-mine", "x-mine",
	} {
		_, err := ParseLanguage(in)
		assert.ErrorContains(t, err, "unknown language", in)
	}
}

// Whatever ParseLanguage returns, the language column of media_subtitle takes: this is its CHECK.
func TestParseLanguage_FitsTheColumn(t *testing.T) {
	column := regexp.MustCompile(`^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$`)
	const letters = "abcdefghijklmnopqrstuvwxyz"
	var tags []string
	for _, a := range letters {
		for _, b := range letters {
			two := string([]rune{a, b})
			tags = append(tags, two, "zh-Hant-"+two)
			for _, c := range letters {
				tags = append(tags, two+string(c), "zh-"+two+string(c))
			}
		}
	}
	for n := range 1000 {
		tags = append(tags, fmt.Sprintf("es-%03d", n))
	}
	for _, script := range language.Supported.Scripts() {
		tags = append(tags, "en-"+script.String())
	}
	// Withdrawn tags that stand for another.
	tags = append(tags, "i-klingon", "i-lux", "zh-min-nan", "zh-guoyu", "zh-xiang", "art-lojban", "no-bok", "sgn-us", "cel-gaulish", "en-GB-oed")
	accepted := 0
	for _, s := range tags {
		if tag, err := ParseLanguage(s); err == nil {
			accepted++
			assert.Regexp(t, column, tag.String(), s)
		}
	}
	assert.Greater(t, accepted, 5000)
}

// A file that is not Unicode is read in its language's Windows code page.
func TestDecode(t *testing.T) {
	utf16 := func(e unicode.Endianness) encoding.Encoding { return unicode.UTF16(e, unicode.UseBOM) }
	tests := []struct {
		name, lang, text string
		enc              encoding.Encoding
	}{
		{"UTF-8", "hu", "Árvíztűrő tükörfúrógép", encoding.Nop},
		{"UTF-8 with a byte order mark", "hu", "Árvíztűrő tükörfúrógép", unicode.UTF8BOM},
		{"UTF-16, little end first", "hu", "Árvíztűrő tükörfúrógép", utf16(unicode.LittleEndian)},
		{"UTF-16, big end first", "hu", "Árvíztűrő tükörfúrógép", utf16(unicode.BigEndian)},
		{"Hungarian", "hu", "Árvíztűrő tükörfúrógép", charmap.Windows1250},
		{"Polish", "pl", "Zażółć gęślą jaźń", charmap.Windows1250},
		{"Serbian in Latin", "sr-Latn", "Đače, ćuti", charmap.Windows1250},
		{"Serbian in Cyrillic", "sr", "Ђаче, ћути", charmap.Windows1251},
		{"Ukrainian", "uk", "Їжак і ґанок", charmap.Windows1251},
		{"English", "en", "“Café” – naïve", charmap.Windows1252},
		{"Icelandic", "is", "Það er þoka", charmap.Windows1252},
		{"Greek", "el", "Καλημέρα", charmap.Windows1253},
		{"Turkish", "tr", "Işık ağı şöyle", charmap.Windows1254},
		{"Hebrew", "he", "שלום", charmap.Windows1255},
		{"Persian", "fa", "سلام", charmap.Windows1256},
		{"Lithuanian", "lt", "Ąžuolas šlama", charmap.Windows1257},
		{"Vietnamese", "vi", "đêm ơi", charmap.Windows1258},
		{"Thai", "th", "สวัสดี", charmap.Windows874},
		{"Japanese", "ja", "こんにちは、世界", japanese.ShiftJIS},
		{"Korean", "ko", "안녕하세요", korean.EUCKR},
		{"Chinese", "zh", "你好,世界", simplifiedchinese.GBK},
		{"Chinese in Taiwan", "zh-TW", "你好,世界", traditionalchinese.Big5},
		{"traditional Chinese", "zh-Hant", "你好,世界", traditionalchinese.Big5},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			data, err := tt.enc.NewEncoder().Bytes([]byte(tt.text))
			require.NoError(t, err)
			assert.Equal(t, tt.text, decode(data, language.MustParse(tt.lang)))
		})
	}

	// What cannot be read costs its own characters and nothing else.
	for name, tt := range map[string]struct{ data, want string }{
		"a broken UTF-8 file that says it is one": {"\xef\xbb\xbfa\xffb", "a\ufffdb"},
		"half a UTF-16 letter at the end":         {"\xff\xfea\x00b", "a\ufffd"},
		"NUL and other controls":                  {"a\x00b\x07c\td\x7f", "abc\td"},
		"line ends":                               {"a\r\nb\rc\nd\r\r\ne", "a\nb\nc\nd\ne"},
	} {
		assert.Equal(t, tt.want, decode([]byte(tt.data), language.English), name)
	}
}
