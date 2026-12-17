package subtitle

import (
	"bytes"
	"errors"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/language"
)

const utf8BOM = "\xef\xbb\xbf"

// ParseLanguage reads a BCP 47 language tag and returns it in canonical form: the tag names one of an
// item's tracks, and en, EN and eng are the same one. It takes a language with an optional script and
// region (pt-BR, zh-Hant) and refuses everything else a tag may carry.
func ParseLanguage(s string) (language.Tag, error) {
	errUnknown := errors.New("unknown language: want a tag such as en, pt-BR or zh-Hant")
	tag, err := language.Parse(s)
	if err != nil {
		return language.Und, errUnknown
	}
	base, script, region := tag.Raw()
	plain, err := language.Compose(base, script, region)
	if err != nil || plain != tag || base.String() == "und" {
		return language.Und, errUnknown
	}
	return tag, nil
}

// decode returns a subtitle file's text with its lines ended by \n. A file says it is Unicode with
// a byte order mark or by being valid UTF-8. Any other is read in the code page Windows uses for its
// language, which is how files from before UTF-8 were saved: nothing in them says so.
func decode(data []byte, lang language.Tag) string {
	var text string
	switch {
	case bytes.HasPrefix(data, []byte("\xff\xfe")), bytes.HasPrefix(data, []byte("\xfe\xff")):
		text = decodeWith(unicode.UTF16(unicode.LittleEndian, unicode.UseBOM), data)
	case utf8.Valid(data), bytes.HasPrefix(data, []byte(utf8BOM)):
		text = strings.ToValidUTF8(strings.TrimPrefix(string(data), utf8BOM), string(utf8.RuneError))
	default:
		text = decodeWith(windowsCodePage(lang), data)
	}
	return clean(text)
}

// clean ends every line with \n and drops the control characters, which are no text (and PostgreSQL
// stores no NUL). \r\r\n is what a text-mode copy of a Windows file leaves: taken as two line ends it
// would put a blank line after every line.
func clean(text string) string {
	text = strings.NewReplacer("\r\r\n", "\n", "\r\n", "\n", "\r", "\n").Replace(text)
	return strings.Map(func(r rune) rune {
		if r < ' ' && r != '\n' && r != '\t' || r == 0x7f {
			return -1
		}
		return r
	}, text)
}

// decodeWith decodes data, with U+FFFD for every byte enc has no character for. Its error says
// nothing more: a file that is no text at all has no cues either.
func decodeWith(enc encoding.Encoding, data []byte) string {
	text, _ := enc.NewDecoder().Bytes(data)
	return string(text)
}

// windowsCodePage is the encoding Windows uses for a language's text in programs without Unicode:
// its script's, and within the Latin script its region's.
func windowsCodePage(lang language.Tag) encoding.Encoding {
	script, _ := lang.Script()
	switch script.String() {
	case "Cyrl":
		return charmap.Windows1251
	case "Grek":
		return charmap.Windows1253
	case "Hebr":
		return charmap.Windows1255
	case "Arab":
		return charmap.Windows1256
	case "Thai":
		return charmap.Windows874
	case "Jpan":
		return japanese.ShiftJIS
	case "Kore":
		return korean.EUCKR
	case "Hans":
		return simplifiedchinese.GBK
	case "Hant":
		return traditionalchinese.Big5
	}
	base, _ := lang.Base()
	switch base.String() {
	case "bs", "cs", "hr", "hu", "pl", "ro", "sk", "sl", "sq", "sr":
		return charmap.Windows1250
	case "az", "tr":
		return charmap.Windows1254
	case "et", "lt", "lv":
		return charmap.Windows1257
	case "vi":
		return charmap.Windows1258
	}
	return charmap.Windows1252
}
