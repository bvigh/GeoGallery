// Package subtitle reads subtitle files, SubRip (.srt) and WebVTT (.vtt), and writes WebVTT, the one
// format browsers play. What it writes comes from the cues it read, never from the file's own bytes:
// times, text, and the tags <i>, <b> and <u>. Positions, colours, styles and notes are dropped: the
// players place every subtitle themselves.
package subtitle

import (
	"cmp"
	"errors"
	"fmt"
	"html"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/language"
)

// Cue is one subtitle: what is shown between two times of the video. Text is WebVTT cue text: one
// line per row and no blank ones, escaped, with only <i>, <b> and <u> tags, all of them closed.
type Cue struct {
	Start, End time.Duration
	Text       string
}

// ErrNoCues refuses a file nothing can be shown from.
var ErrNoCues = errors.New("no subtitles found in the file")

// Parse reads the cues of a subtitle file, ordered by their start. The format is told by the
// content, not by a name. lang is the language of the text, which decides how a file that is not
// Unicode is read (decode).
//
// A cue that ends no later than it starts, or has no text, is left out, as a player would never show
// it. A file without any other cue is ErrNoCues.
func Parse(data []byte, lang language.Tag) ([]Cue, error) {
	lines := strings.Split(strings.TrimSpace(decode(data, lang)), "\n")
	vtt := isWebVTT(lines)

	var cues []Cue
	for i := 0; i < len(lines); i++ {
		start, end, ok := parseTiming(lines[i])
		if !ok {
			continue
		}
		// WebVTT ends a cue at a blank line. A SubRip cue goes on to the next time line, so that a
		// blank line inside a subtitle does not cost the rest of its text.
		first := i + 1
		next := first
		for next < len(lines) && !isTiming(lines[next]) && !(vtt && isBlank(lines[next])) {
			next++
		}
		text := lines[first:next]
		// The number SubRip writes above the next cue's time line.
		if !vtt && next < len(lines) && len(text) > 0 && isNumber(text[len(text)-1]) {
			text = text[:len(text)-1]
		}
		i = next - 1
		if end <= start {
			continue
		}
		if t := cueText(strings.Join(text, "\n")); t != "" {
			cues = append(cues, Cue{Start: start, End: end, Text: t})
		}
	}
	if len(cues) == 0 {
		return nil, ErrNoCues
	}
	slices.SortStableFunc(cues, func(a, b Cue) int { return cmp.Compare(a.Start, b.Start) })
	return cues, nil
}

// WebVTT writes cues as a WebVTT file.
func WebVTT(cues []Cue) string {
	var b strings.Builder
	b.WriteString("WEBVTT\n")
	for _, c := range cues {
		fmt.Fprintf(&b, "\n%s --> %s\n%s\n", timestamp(c.Start), timestamp(c.End), c.Text)
	}
	return b.String()
}

func timestamp(d time.Duration) string {
	ms := d.Milliseconds()
	return fmt.Sprintf("%02d:%02d:%02d.%03d", ms/3_600_000, ms/60_000%60, ms/1000%60, ms%1000)
}

// isWebVTT reports whether a file starts as a WebVTT file does: WEBVTT, alone on its line or
// followed by a space or a tab.
func isWebVTT(lines []string) bool {
	rest, ok := strings.CutPrefix(lines[0], "WEBVTT")
	return ok && (rest == "" || rest[0] == ' ' || rest[0] == '\t')
}

func isBlank(line string) bool { return strings.TrimSpace(line) == "" }

// isNumber reports whether a line holds digits and nothing else.
func isNumber(line string) bool {
	line = strings.TrimSpace(line)
	return line != "" && strings.Trim(line, "0123456789") == ""
}

// timing is a cue's time line. SubRip writes 00:01:02,500 and WebVTT 00:01:02.500 or 01:02.500;
// each is read in either file. What follows the end is a position (a WebVTT cue's settings, a SubRip
// cue's coordinates) and is dropped.
var timing = regexp.MustCompile(
	`^\s*(?:(\d{1,4}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d+))?\s*-->\s*(?:(\d{1,4}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d+))?(?:\s.*)?$`)

func parseTiming(line string) (start, end time.Duration, ok bool) {
	if !strings.Contains(line, "-->") {
		return 0, 0, false
	}
	m := timing.FindStringSubmatch(line)
	if m == nil {
		return 0, 0, false
	}
	return clock(m[1:5]), clock(m[5:9]), true
}

func isTiming(line string) bool {
	_, _, ok := parseTiming(line)
	return ok
}

// clock adds up the hours, minutes, seconds and decimals of a time line's one time, all digits; the
// hours and the decimals may be missing.
func clock(m []string) time.Duration {
	h, _ := strconv.Atoi(m[0])
	min, _ := strconv.Atoi(m[1])
	s, _ := strconv.Atoi(m[2])
	ms, _ := strconv.Atoi((m[3] + "000")[:3])
	return time.Duration(h)*time.Hour + time.Duration(min)*time.Minute + time.Duration(s)*time.Second +
		time.Duration(ms)*time.Millisecond
}

// markup is what a cue's text may carry beside its words: an HTML-like tag (<i>, </font>,
// <v Bob>), a WebVTT time inside a cue (<00:01.500>), and an SSA override ({\an8}), which some SubRip
// files keep from the file they were made from.
var markup = regexp.MustCompile(`<(/?)([A-Za-z]+)[^<>]*>|<[\d:.]+>|\{\\[^{}]*\}`)

var escape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

// cueText turns a cue's lines into WebVTT cue text. <i>, <b> and <u> stay, without attributes and
// closed in order; a <br> is a new line; any other markup goes and leaves its words. Empty when there
// is nothing to read.
//
// A tag inside another of its own name changes nothing on screen and is dropped. That also keeps a
// file of nothing but tags cheap, to read here and to draw in a browser.
func cueText(raw string) string {
	var (
		out     strings.Builder
		open    []string // the tags still to be closed, the innermost last: each name once at most
		written bool     // some text is out
		newLine bool     // the next text starts a new line
	)
	text := func(s string) {
		for i, line := range strings.Split(clean(html.UnescapeString(s)), "\n") {
			if i > 0 {
				newLine = written
			}
			if isBlank(line) {
				// The space between two tags of a line.
				if line != "" && written && !newLine {
					out.WriteByte(' ')
				}
				continue
			}
			if newLine {
				out.WriteByte('\n')
				newLine = false
			}
			out.WriteString(escape.Replace(line))
			written = true
		}
	}

	from := 0
	for _, m := range markup.FindAllStringSubmatchIndex(raw, -1) {
		text(raw[from:m[0]])
		from = m[1]
		if m[4] < 0 {
			continue // a time or an override
		}
		closing, name := m[2] != m[3], strings.ToLower(raw[m[4]:m[5]])
		switch isOpen := slices.Contains(open, name); {
		case name == "br":
			text("\n")
		case name != "i" && name != "b" && name != "u":
		case !closing && !isOpen:
			out.WriteString("<" + name + ">")
			open = append(open, name)
		case closing && isOpen:
			for last := ""; last != name; {
				last, open = open[len(open)-1], open[:len(open)-1]
				out.WriteString("</" + last + ">")
			}
		}
	}
	text(raw[from:])
	if !written {
		return ""
	}
	for _, name := range slices.Backward(open) {
		out.WriteString("</" + name + ">")
	}
	return out.String()
}
