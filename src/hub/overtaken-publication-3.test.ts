import {test} from 'bun:test';
import cases from './overtaken-publication.cases';
import {part} from './testing';

cases(part(test,3,3));
