package subtitle

import (
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/text/language"
)

func ms(n int) time.Duration { return time.Duration(n) * time.Millisecond }

const srtSample = `1
00:00:01,000 --> 00:00:03,500
Hello there.

2
00:00:04,000 --> 00:00:06,000
<i>Two rows,</i>
the second & last.

3
01:02:03,004 --> 01:02:05,678
The end.
`

const vttSample = `WEBVTT - made by hand
Kind: captions
Language: en

NOTE
A comment, with a blank line
under it.

STYLE
::cue { color: red }

REGION
id:fred

intro
00:01.000 --> 00:03.500 line:0 position:20% align:start
Hello there.

00:00:04.000 --> 00:00:06.000
<i>Two rows,</i>
the second &amp; last.

NOTE the last one

3
01:02:03.004 --> 01:02:05.678
<v Bob>The end.</v>
`

// Both formats give the same cues.
func TestParse_Formats(t *testing.T) {
	want := []Cue{
		{ms(1000), ms(3500), "Hello there."},
		{ms(4000), ms(6000), "<i>Two rows,</i>\nthe second &amp; last."},
		{ms(3723004), ms(3725678), "The end."},
	}
	for name, file := range map[string]string{
		"SubRip":                        srtSample,
		"SubRip, Windows line ends":     strings.ReplaceAll(srtSample, "\n", "\r\n"),
		"SubRip, old Mac line ends":     strings.ReplaceAll(srtSample, "\n", "\r"),
		"SubRip, doubled line ends":     strings.ReplaceAll(srtSample, "\n", "\r\r\n"),
		"SubRip, blank lines around":    "\n\n" + srtSample + "\n\n\n",
		"SubRip, no line end":           strings.TrimSpace(srtSample),
		"SubRip, with a byte order":     utf8BOM + srtSample,
		"WebVTT":                        vttSample,
		"WebVTT, Windows line ends":     strings.ReplaceAll(vttSample, "\n", "\r\n"),
		"WebVTT, with a byte order":     utf8BOM + vttSample,
		"WebVTT, blank lines above":     "\n\n" + vttSample,
		"WebVTT, nothing on its header": "WEBVTT" + strings.TrimPrefix(vttSample, "WEBVTT - made by hand"),
	} {
		t.Run(name, func(t *testing.T) {
			got, err := Parse([]byte(file), language.English)
			require.NoError(t, err)
			assert.Equal(t, want, got)
		})
	}
}

func TestParse_Times(t *testing.T) {
	tests := []struct {
		line       string
		start, end time.Duration
		ok         bool
	}{
		{"00:00:01,000 --> 00:00:02,000", ms(1000), ms(2000), true},
		{"00:00:01.000 --> 00:00:02.000", ms(1000), ms(2000), true},
		{"00:01.000 --> 00:02.000", ms(1000), ms(2000), true},
		{"0:0:1,0 --> 0:0:2,5", ms(1000), ms(2500), true},
		{"00:00:01 --> 00:00:02", ms(1000), ms(2000), true},
		{"00:00:01,123456 --> 00:00:02,9999", ms(1123), ms(2999), true},
		{"  00:00:01,000  -->  00:00:02,000  ", ms(1000), ms(2000), true},
		{"00:00:01,000-->00:00:02,000", ms(1000), ms(2000), true},
		{"00:00:01,000 --> 00:00:02,000 X1:100 X2:200 Y1:1 Y2:2", ms(1000), ms(2000), true},
		{"00:00:01.000 --> 00:00:02.000\tline:0", ms(1000), ms(2000), true},
		{"100:00:00,000 --> 100:00:01,000", 100 * time.Hour, 100*time.Hour + ms(1000), true},
		{"00:00:01,000 -> 00:00:02,000", 0, 0, false},
		{"00:00:01,000 --> ", 0, 0, false},
		{"00:00:01,000 --> 00:00:02,000x", 0, 0, false},
		{"one --> two", 0, 0, false},
		{"-00:00:01,000 --> 00:00:02,000", 0, 0, false},
		{"12345:00:00,000 --> 12345:00:01,000", 0, 0, false},
	}
	for _, tt := range tests {
		start, end, ok := parseTiming(tt.line)
		assert.Equal(t, tt.ok, ok, tt.line)
		assert.Equal(t, []time.Duration{tt.start, tt.end}, []time.Duration{start, end}, tt.line)
	}
}

// What belongs to a cue: where its text ends in each format, and which cues are left out.
func TestParse_Cues(t *testing.T) {
	tests := []struct {
		name string
		file string
		want []string
	}{
		{"a number alone is text, not the next cue's number",
			"1\n00:00:01,000 --> 00:00:02,000\n42\n\n2\n00:00:03,000 --> 00:00:04,000\n7\n",
			[]string{"42", "7"}},
		{"SubRip without numbers",
			"00:00:01,000 --> 00:00:02,000\n42\n\n00:00:03,000 --> 00:00:04,000\nTwo\n",
			[]string{"42", "Two"}},
		{"SubRip without blank lines",
			"1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\nTwo\n",
			[]string{"One", "Two"}},
		{"a blank line inside a SubRip cue keeps the rest of its text",
			"1\n00:00:01,000 --> 00:00:02,000\nOne\n\nmore\n\n2\n00:00:03,000 --> 00:00:04,000\nTwo\n",
			[]string{"One\nmore", "Two"}},
		{"a blank line ends a WebVTT cue",
			"WEBVTT\n\n00:01.000 --> 00:02.000\nOne\n\nnot text\n\n00:03.000 --> 00:04.000\nTwo\n",
			[]string{"One", "Two"}},
		{"WebVTT cues without a blank line between them",
			"WEBVTT\n\n00:01.000 --> 00:02.000\nOne\n00:03.000 --> 00:04.000\nTwo\n",
			[]string{"One", "Two"}},
		{"an arrow inside the text",
			"1\n00:00:01,000 --> 00:00:02,000\nHome --> office\n",
			[]string{"Home --&gt; office"}},
		{"ordered by start, and those of one start as in the file",
			"1\n00:00:05,000 --> 00:00:06,000\nLast\n\n2\n00:00:01,000 --> 00:00:02,000\nFirst\n\n3\n00:00:01,000 --> 00:00:03,000\nSecond\n",
			[]string{"First", "Second", "Last"}},
		{"a cue without text, or one that ends as it starts or before, is left out",
			"1\n00:00:01,000 --> 00:00:02,000\n\n2\n00:00:03,000 --> 00:00:03,000\nNo time\n\n3\n00:00:05,000 --> 00:00:04,000\nBackwards\n\n4\n00:00:06,000 --> 00:00:07,000\nGood\n",
			[]string{"Good"}},
		{"a word that only starts like the header makes no WebVTT file",
			"WEBVTTX\n\n1\n00:00:01,000 --> 00:00:02,000\nOne\n\nmore\n",
			[]string{"One\nmore"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cues, err := Parse([]byte(tt.file), language.English)
			require.NoError(t, err)
			got := []string{}
			for _, c := range cues {
				got = append(got, c.Text)
			}
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestParse_NoCues(t *testing.T) {
	for name, file := range map[string]string{
		"empty":                "",
		"blank":                " \n\n",
		"text":                 "Dear diary,\nnothing happened.\n",
		"a header alone":       "WEBVTT\n",
		"only empty cues":      "1\n00:00:01,000 --> 00:00:02,000\n<i></i>\n",
		"SubStation Alpha":     "[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Hello\n",
		"MicroDVD":             "{25}{50}Hello\n",
		"a picture":            "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00",
		"half a UTF-16 letter": "\xff\xfe1",
	} {
		t.Run(name, func(t *testing.T) {
			cues, err := Parse([]byte(file), language.English)
			assert.ErrorIs(t, err, ErrNoCues)
			assert.Nil(t, cues)
		})
	}
}

func TestCueText(t *testing.T) {
	tests := []struct {
		name, raw, want string
	}{
		{"plain", "Hello", "Hello"},
		{"spaces and blank lines around", "\n  Hello  \n\n\nthere\n", "  Hello  \nthere"},
		{"i, b and u stay", "<i>a</i> <b>b</b> <u>c</u>", "<i>a</i> <b>b</b> <u>c</u>"},
		{"in lower case and bare", `<I>a</I><b class="x">b</b><i.loud>c</i>`, "<i>a</i><b>b</b><i>c</i>"},
		{"across lines", "<i>a\nb</i>", "<i>a\nb</i>"},
		{"a closing tag on a line of its own", "<i>a\n</i>\n", "<i>a</i>"},
		{"closed at the end", "<i><b>a", "<i><b>a</b></i>"},
		{"closed in order", "<i>a<b>b</i>c</b>", "<i>a<b>b</b></i>c"},
		{"a closing tag nothing opened", "a</i>b", "ab"},
		{"a tag inside its own kind", "<i>a<i>b</i></i>c", "<i>ab</i>c"},
		{"other tags go, their words stay",
			`<font color="#ff0000">Red</font> <c.yellow>and</c> <v Bob>Bob</v> <ruby>x<rt>y</rt></ruby>`, "Red and Bob xy"},
		{"a tag over two lines", "<font\ncolor=red>Red</font>", "Red"},
		{"a break is a new line", "a<br>b<BR />c", "a\nb\nc"},
		{"times inside a cue go", "<00:00:01.500><c>One </c><00:02.000><c>two</c>", "One two"},
		{"SSA overrides go", `{\an8}{\i1}Top{\i0}`, "Top"},
		{"other braces stay", "{Bob}", "{Bob}"},
		{"a sign that is no tag", "1 < 2, 3 > 2, I <3 you", "1 &lt; 2, 3 &gt; 2, I &lt;3 you"},
		{"character references", "AT&T, AT&amp;T, &lt;i&gt; &eacute;&nbsp;", "AT&amp;T, AT&amp;T, &lt;i&gt; é\u00a0"},
		{"line ends and controls as character references", "a&#13;&#10;&#13;&#10;b&#7;c", "a\nbc"},
		{"a script is only its words", "<script>alert(1)</script>", "alert(1)"},
		{"tags without words", "<i> </i>\n<b></b>", ""},
		{"nothing", "", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, cueText(tt.raw))
		})
	}
}

// A file may be 2 MiB. One made of tags only must not take the square of that: searching every tag
// left open for each closing one took minutes.
func TestParse_ManyTags(t *testing.T) {
	const n = 200_000
	file := "1\n00:00:01,000 --> 00:00:02,000\n" + strings.Repeat("<i>", n) + strings.Repeat("</b>", n) + "x\n"
	cues, err := Parse([]byte(file), language.English)
	require.NoError(t, err)
	assert.Equal(t, []Cue{{ms(1000), ms(2000), "<i>x</i>"}}, cues)
}

func TestWebVTT(t *testing.T) {
	cues := []Cue{
		{ms(1000), ms(3500), "Hello there."},
		{ms(3723004), ms(3725678), "Two\nrows"},
		{123 * time.Hour, 123*time.Hour + ms(59_999), "Long"},
	}
	file := WebVTT(cues)
	assert.Equal(t, `WEBVTT

00:00:01.000 --> 00:00:03.500
Hello there.

01:02:03.004 --> 01:02:05.678
Two
rows

123:00:00.000 --> 123:00:59.999
Long
`, file)

	again, err := Parse([]byte(file), language.English)
	require.NoError(t, err)
	assert.Equal(t, cues, again, "what is written is read back as it was")
}

// No file panics, and whatever is written is a WebVTT file: blocks apart by one blank line, each a
// time line and at least one line of text, with no tag but the three, all closed.
func FuzzParse(f *testing.F) {
	for _, seed := range []string{
		srtSample, vttSample, utf8BOM + srtSample, "\xff\xfe1\x00\n\x00", "\xfe\xff\x001",
		"1\n00:00:01,000 --> 00:00:02,000\n<i>a<b>b</i>c\n\n2\n00:00:03,000 --> 00:00:04,000\n{\\an8}x &#13;&#13; y\n",
		"WEBVTT\n\n00:01.000 --> 00:02.000\n<00:01.500><c>a</c> & <\n",
	} {
		f.Add([]byte(seed), "en")
		f.Add([]byte(seed), "hu")
		f.Add([]byte(seed), "ja")
	}
	timeLine := regexp.MustCompile(`^\d{2,}:\d\d:\d\d\.\d{3} --> \d{2,}:\d\d:\d\d\.\d{3}$`)
	anyTag := regexp.MustCompile(`<[^>]*>`)
	f.Fuzz(func(t *testing.T, data []byte, lang string) {
		tag, err := ParseLanguage(lang)
		if err != nil {
			tag = language.English
		}
		cues, err := Parse(data, tag)
		if err != nil {
			require.ErrorIs(t, err, ErrNoCues)
			return
		}
		file := WebVTT(cues)
		require.True(t, utf8.ValidString(file))
		require.True(t, strings.HasSuffix(file, "\n"))
		blocks := strings.Split(strings.TrimSuffix(file, "\n"), "\n\n")
		require.Equal(t, "WEBVTT", blocks[0])
		require.Len(t, blocks, len(cues)+1)
		for i, block := range blocks[1:] {
			lines := strings.Split(block, "\n")
			require.Regexp(t, timeLine, lines[0])
			require.Greater(t, len(lines), 1, "a cue has text")
			require.Greater(t, cues[i].End, cues[i].Start)
			for _, line := range lines[1:] {
				require.NotEmpty(t, line)
				require.NotContains(t, line, "-->")
				require.NotContains(t, line, "\r")
				require.NotContains(t, line, "\x00")
			}
			var open []string
			for _, tag := range anyTag.FindAllString(cues[i].Text, -1) {
				switch tag {
				case "<i>", "<b>", "<u>":
					require.NotContains(t, open, tag[1:2], "a tag inside its own kind")
					open = append(open, tag[1:2])
				case "</i>", "</b>", "</u>":
					require.NotEmpty(t, open)
					require.Equal(t, open[len(open)-1], tag[2:3], "closed in order")
					open = open[:len(open)-1]
				default:
					t.Fatalf("a tag came through: %q", tag)
				}
			}
			require.Empty(t, open, "every tag is closed")
		}
	})
}
